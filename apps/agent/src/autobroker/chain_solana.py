"""REAL chain client: the Mandate Vault program on Solana devnet (program/, IDL in program/idl).

Devnet and test tokens only. Instructions are encoded by hand from the IDL (8-byte discriminator
plus borsh arguments), so the only dependency is `solders` for keys, addresses and signing.

Who signs what:
- agent key (AGENT_KEYPAIR_PATH): authorize_bid, release_bid, settle_lot, set_audit_root.
- demo user key (USER_KEYPAIR_PATH): create_mandate, revoke, withdraw, and the co-signature on an
  over-limit bid. The web UI has no wallet, so this key stands in for the user's wallet. In a real
  product the user signs these in their own wallet and this service never holds that key.
- merchant key: not held here. `record_refund` is the auction's instruction.

The program stores only what it enforces. The off-chain terms of a mandate (landed-cost limit,
FX snapshot, allowed fuel, minimum year) are kept in apps/agent/.data/mandates.json.
"""
from __future__ import annotations

import base64
import hashlib
import json
import struct
import threading
import time
from decimal import Decimal
from pathlib import Path
from typing import Any

import httpx
from solders.hash import Hash
from solders.instruction import AccountMeta, Instruction
from solders.keypair import Keypair
from solders.pubkey import Pubkey
from solders.transaction import Transaction

from .config import settings
from .models import MandateView

REPO = Path(__file__).resolve().parents[4]
IDL = json.loads((REPO / "program" / "idl" / "mandate_vault.json").read_text(encoding="utf-8"))
PROGRAM_ID = Pubkey.from_string(IDL["address"])
DISCRIMINATOR = {ix["name"]: bytes(ix["discriminator"]) for ix in IDL["instructions"]}
ERROR_NAMES = {e["code"]: e["name"] for e in IDL["errors"]}
SYSTEM_PROGRAM = Pubkey.from_string("11111111111111111111111111111111")
ATA_PROGRAM = Pubkey.from_string("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL")
TERMS_FILE = Path(__file__).resolve().parents[2] / ".data" / "mandates.json"
READ_TTL_S = 2.0  # the public devnet RPC is rate limited; state is re-read at most this often
BID_STATUS = ("active", "released", "settled")


def _sha(text: str) -> bytes:
    return hashlib.sha256(text.encode("utf-8")).digest()


def _hash32(value: str) -> bytes:
    """A 32-byte value given as 64 hex characters, or the sha256 of any other text."""
    try:
        raw = bytes.fromhex(value)
        if len(raw) == 32:
            return raw
    except ValueError:
        pass
    return _sha(value)


def _load_keypair(path: str) -> Keypair:
    p = Path(path)
    if not p.is_absolute():
        p = REPO / p
    return Keypair.from_bytes(bytes(json.loads(p.read_text(encoding="utf-8"))))


class SolanaChain:
    def __init__(self, error_cls: type[Exception], auth_cls: Any):
        import os

        self._error, self._auth = error_cls, auth_cls
        self.rpc_url = os.getenv("SOLANA_RPC_URL", "https://api.devnet.solana.com")
        self.agent = _load_keypair(settings().agent_keypair_path)
        self.user = _load_keypair(os.getenv("USER_KEYPAIR_PATH", "./keys/user-keypair.json"))
        self.mint = Pubkey.from_string(os.environ["TEST_USDC_MINT"])
        self._merchant_env = os.getenv("MERCHANT_PUBKEY", "")
        self._lock = threading.RLock()
        # One kept-alive connection: a new TLS handshake per call cost about half of each transaction.
        self._http = httpx.Client(timeout=20)
        self._blockhash: tuple[float, Hash] | None = None
        self._cache: dict[str, tuple[float, Any]] = {}
        self._token_program: Pubkey | None = None
        self._merchant: Pubkey | None = None

    # ------------------------------------------------------------------ RPC
    def _rpc(self, method: str, params: list) -> Any:
        body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode()
        out = None
        for attempt in range(4):  # the public devnet RPC drops and rate-limits requests; a signed
            try:                  # transaction is safe to resend, the cluster de-duplicates it
                r = self._http.post(self.rpc_url, content=body, headers={"Content-Type": "application/json"})
                r.raise_for_status()
                out = r.json()
                break
            except (httpx.HTTPError, OSError, ValueError) as exc:
                if attempt == 3:
                    raise self._error("RpcUnavailable", f"{method}: {type(exc).__name__}") from exc
                time.sleep(1.5 * (attempt + 1))
        if "error" in out:
            raise self._reject(out["error"])
        return out["result"]

    def _reject(self, err: dict) -> Exception:
        data = err.get("data") or {}
        return self._from_tx_error(data.get("err"), data.get("logs") or [], err.get("message", "rpc error"))

    def _from_tx_error(self, tx_err: Any, logs: list[str], fallback: str) -> Exception:
        code = None
        if isinstance(tx_err, dict) and "InstructionError" in tx_err:
            inner = tx_err["InstructionError"][1]
            if isinstance(inner, dict):
                code = inner.get("Custom")
        if code in ERROR_NAMES:
            return self._error(ERROR_NAMES[code], f"rejected by the Mandate Vault program (code {code})")
        tail = next((line for line in reversed(logs) if "Error" in line or "failed" in line), fallback)
        return self._error("ChainRejected", str(tail)[:300])

    def _account(self, address: Pubkey) -> bytes | None:
        value = self._rpc("getAccountInfo", [str(address), {"encoding": "base64", "commitment": "confirmed"}])["value"]
        return base64.b64decode(value["data"][0]) if value else None

    def _send(self, ix: Instruction, signers: list[Keypair]) -> str:
        """Simulates first (a rejected call never lands), sends, and waits for confirmation."""
        with self._lock:
            if self._blockhash is None or time.monotonic() - self._blockhash[0] > 30:  # valid for about a minute
                self._blockhash = (time.monotonic(), Hash.from_string(
                    self._rpc("getLatestBlockhash", [{"commitment": "confirmed"}])["value"]["blockhash"]))
            blockhash = self._blockhash[1]
            tx = Transaction.new_signed_with_payer([ix], signers[0].pubkey(), signers, blockhash)
            sig = self._rpc("sendTransaction", [base64.b64encode(bytes(tx)).decode(),
                                                {"encoding": "base64", "preflightCommitment": "confirmed"}])
            for _ in range(150):
                status = self._rpc("getSignatureStatuses", [[sig]])["value"][0]
                if status and status.get("err"):
                    raise self._from_tx_error(status["err"], [], "transaction failed")
                if status and status.get("confirmationStatus") in ("confirmed", "finalized"):
                    self._cache.clear()
                    return sig
                time.sleep(0.2)
            raise self._error("ChainRejected", f"transaction {sig} was not confirmed in 30 s")

    # ------------------------------------------------------------------ addresses
    def _token_program_id(self) -> Pubkey:
        if self._token_program is None:
            owner = self._rpc("getAccountInfo", [str(self.mint), {"encoding": "base64"}])["value"]["owner"]
            self._token_program = Pubkey.from_string(owner)
        return self._token_program

    def _ata(self, owner: Pubkey) -> Pubkey:
        return Pubkey.find_program_address([bytes(owner), bytes(self._token_program_id()), bytes(self.mint)], ATA_PROGRAM)[0]

    def _bid_pda(self, mandate: Pubkey, lot_id: str) -> Pubkey:
        return Pubkey.find_program_address([b"bid", bytes(mandate), _sha(lot_id)], PROGRAM_ID)[0]

    def merchant(self) -> Pubkey:
        """MERCHANT_PUBKEY, else the merchant of the team's reference mandate on devnet."""
        if self._merchant is None:
            if self._merchant_env:
                self._merchant = Pubkey.from_string(self._merchant_env)
            else:
                ref = self._account(Pubkey.from_string("7cUz2ftB15PznB38PqY1F38McVxUyZDTkEvJ9SvasBkV"))
                if ref is None:
                    raise self._error("ChainRejected", "set MERCHANT_PUBKEY: the reference mandate is not on this cluster")
                self._merchant = Pubkey.from_bytes(ref[72:104])
        return self._merchant

    # ------------------------------------------------------------------ off-chain terms
    def _terms(self) -> dict:
        try:
            return json.loads(TERMS_FILE.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}

    def _save_terms(self, address: str, terms: dict) -> None:
        all_terms = self._terms()
        all_terms[address] = terms
        TERMS_FILE.parent.mkdir(parents=True, exist_ok=True)
        TERMS_FILE.write_text(json.dumps(all_terms, indent=1), encoding="utf-8")

    # ------------------------------------------------------------------ user-signed (demo wallet)
    def create_mandate(self, **fields) -> MandateView:
        """The demo user's key signs create_mandate. On the solana rail the program moves
        totalCap test USDC from the user's token account into the mandate's vault."""
        mandate_id = int(time.time() * 1000)
        mandate = Pubkey.find_program_address([b"mandate", bytes(self.user.pubkey()), struct.pack("<Q", mandate_id)], PROGRAM_ID)[0]
        rail = 0 if fields.get("rail", "solana") == "solana" else 1
        if rail == 0:  # the vault is funded from the user's token account: check before signing
            have = int(self._rpc("getTokenAccountBalance", [str(self._ata(self.user.pubkey()))])["value"]["amount"])
            if have < int(fields["totalCap"]):
                raise self._error("InsufficientFunds", f"the demo wallet holds {have // 1_000_000} test USDC, "
                                                       f"the mandate needs {int(fields['totalCap']) // 1_000_000}")
        data = DISCRIMINATOR["create_mandate"] + struct.pack("<QB", mandate_id, rail) + bytes(self.agent.pubkey()) \
            + bytes(self.merchant()) + struct.pack("<QQHq", int(fields["totalCap"]), int(fields["maxPerLot"]),
                                                   int(fields.get("maxLots", 1)), int(fields["expiresAt"]))
        accounts = [AccountMeta(self.user.pubkey(), True, True), AccountMeta(mandate, False, True),
                    AccountMeta(self.mint, False, False), AccountMeta(self._ata(self.user.pubkey()), False, True),
                    AccountMeta(self._ata(mandate), False, True), AccountMeta(self._token_program_id(), False, False),
                    AccountMeta(ATA_PROGRAM, False, False), AccountMeta(SYSTEM_PROGRAM, False, False)]
        self._send(Instruction(PROGRAM_ID, data, accounts), [self.user])
        self._save_terms(str(mandate), {"landedCostLimitTetri": int(fields["landedCostLimitTetri"]),
                                        "fxUsdGel": str(fields["fxUsdGel"]),
                                        "allowedFuel": list(fields.get("allowedFuel") or []),
                                        "minYear": int(fields.get("minYear") or 0)})
        return self.get_mandate(str(mandate))

    def revoke(self, address: str) -> str:
        mandate = Pubkey.from_string(address)
        sig = self._send(Instruction(PROGRAM_ID, DISCRIMINATOR["revoke"],
                                     [AccountMeta(self.user.pubkey(), True, False), AccountMeta(mandate, False, True)]),
                         [self.user])
        try:  # give the unspent test USDC back to the user; refused while a reservation is open
            self.withdraw(address)
        except Exception:
            pass
        return sig

    def withdraw(self, address: str) -> str:
        mandate = Pubkey.from_string(address)
        accounts = [AccountMeta(self.user.pubkey(), True, False), AccountMeta(mandate, False, True),
                    AccountMeta(self.mint, False, False), AccountMeta(self._ata(mandate), False, True),
                    AccountMeta(self._ata(self.user.pubkey()), False, True),
                    AccountMeta(self._token_program_id(), False, False)]
        return self._send(Instruction(PROGRAM_ID, DISCRIMINATOR["withdraw"], accounts), [self.user])

    def record_refund(self, mandate: str, amount: int) -> str:
        raise self._error("Unauthorized", "record_refund is signed by the merchant (the auction), not by the agent")

    # ------------------------------------------------------------------ ChainClient
    def get_mandate(self, address: str) -> MandateView:
        with self._lock:
            hit = self._cache.get("m:" + address)
            if hit and time.monotonic() - hit[0] < READ_TTL_S:
                return hit[1].model_copy(deep=True)
            raw = self._account(Pubkey.from_string(address))
            if raw is None:
                raise self._error("NotFound", f"no mandate account at {address}")
            d = raw[8:]
            user, agent, merchant = (str(Pubkey.from_bytes(d[i:i + 32])) for i in (0, 32, 64))
            _mandate_id, rail, total, per_lot, spent, reserved, max_lots, lots_won, expires, revoked = \
                struct.unpack_from("<QBQQQQHHqB", d, 128)
            terms = self._terms().get(address, {})
            view = MandateView(address=address, user=user, agent=agent, merchant=merchant,
                               rail="solana" if rail == 0 else "tbc", totalCap=total, maxPerLot=per_lot,
                               spent=spent, reserved=reserved, maxLots=max_lots, lotsWon=lots_won,
                               expiresAt=expires, revoked=bool(revoked),
                               # unknown terms: a limit of 0 lets nothing through, which is the safe side
                               landedCostLimitTetri=int(terms.get("landedCostLimitTetri", 0)),
                               fxUsdGel=Decimal(str(terms.get("fxUsdGel", "2.70"))),
                               allowedFuel=terms.get("allowedFuel", []), minYear=int(terms.get("minYear", 0)))
            self._cache["m:" + address] = (time.monotonic(), view)
            return view.model_copy(deep=True)

    def bid_auth(self, mandate: str, lot_id: str):
        with self._lock:
            key = f"b:{mandate}:{lot_id}"
            hit = self._cache.get(key)
            if hit and time.monotonic() - hit[0] < READ_TTL_S:
                return hit[1]
            raw = self._account(self._bid_pda(Pubkey.from_string(mandate), lot_id))
            auth = None
            if raw is not None:
                amount, status, cosigned = struct.unpack_from("<QBB", raw, 8 + 64)
                auth = self._auth(mandate=mandate, lotId=lot_id, amount=amount, status=BID_STATUS[status],
                                  cosigned=bool(cosigned))
            self._cache[key] = (time.monotonic(), auth)
            return auth

    def authorize_bid(self, mandate: str, lot_id: str, amount_units: int, *, cosigned: bool = False) -> str:
        m = Pubkey.from_string(mandate)
        data = DISCRIMINATOR["authorize_bid_cosigned" if cosigned else "authorize_bid"] + _sha(lot_id) \
            + struct.pack("<Q", int(amount_units))
        accounts = [AccountMeta(self.agent.pubkey(), True, True)]
        if cosigned:
            accounts.append(AccountMeta(self.user.pubkey(), True, False))
        accounts += [AccountMeta(m, False, True), AccountMeta(self._bid_pda(m, lot_id), False, True),
                     AccountMeta(SYSTEM_PROGRAM, False, False)]
        return self._send(Instruction(PROGRAM_ID, data, accounts), [self.agent, self.user] if cosigned else [self.agent])

    def release_bid(self, mandate: str, lot_id: str) -> str:
        m = Pubkey.from_string(mandate)
        accounts = [AccountMeta(self.agent.pubkey(), True, False), AccountMeta(m, False, True),
                    AccountMeta(self._bid_pda(m, lot_id), False, True)]
        return self._send(Instruction(PROGRAM_ID, DISCRIMINATOR["release_bid"], accounts), [self.agent])

    def settle_lot(self, mandate: str, lot_id: str, final_amount_units: int, payment_ref: str = "") -> str:
        m = Pubkey.from_string(mandate)
        merchant = Pubkey.from_string(self.get_mandate(mandate).merchant)
        data = DISCRIMINATOR["settle_lot"] + struct.pack("<Q", int(final_amount_units)) + _hash32(payment_ref)
        accounts = [AccountMeta(self.agent.pubkey(), True, False), AccountMeta(m, False, True),
                    AccountMeta(self._bid_pda(m, lot_id), False, True), AccountMeta(self.mint, False, False),
                    AccountMeta(self._ata(m), False, True), AccountMeta(self._ata(merchant), False, True),
                    AccountMeta(self._token_program_id(), False, False)]
        return self._send(Instruction(PROGRAM_ID, data, accounts), [self.agent])

    def set_audit_root(self, mandate: str, root_hex: str) -> str:
        accounts = [AccountMeta(self.agent.pubkey(), True, False), AccountMeta(Pubkey.from_string(mandate), False, True)]
        return self._send(Instruction(PROGRAM_ID, DISCRIMINATOR["set_audit_root"] + _hash32(root_hex), accounts), [self.agent])

    def audit_root(self, address: str) -> str | None:
        raw = self._account(Pubkey.from_string(address))
        return raw[8 + 128 + 54:][:32].hex() if raw else None  # after the 54 bytes of numeric fields
