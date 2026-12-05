"""Chain client: the control component the agent talks to before any money moves.

WHAT IS REAL AND WHAT IS MOCK
- REAL (not in this file): the Anchor program on Solana devnet that holds the mandate and
  rejects any bid authorization outside it. That program is the actual control.
- MOCK: `MockChain` below. It is an IN-MEMORY MOCK of that Anchor program. It applies the
  same rules in the same way (per-lot limit, total cap, expiry, revocation, lot count), so the
  demo can show a hijacked agent being stopped, but nothing it does touches Solana. Its
  "signatures" start with `MOCK` and are not devnet transaction signatures.
- PLACEHOLDER: `SolanaChain`. Every method raises NotImplementedError until the Anchor IDL
  and program id are available.
- Not mocked: the signer check. The real program rejects a caller that is not the mandate's
  agent key (`WrongAgent`). MockChain has no signers, so it never raises `WrongAgent`.

All amounts are test-USDC base units (integers).
"""
from __future__ import annotations

import secrets
import threading
import time
from typing import Callable, Literal, Protocol

from pydantic import BaseModel

from .config import settings
from .models import MandateView

ERROR_CODES = (
    "OverPerLot", "OverTotalCap", "Expired", "Revoked", "WrongAgent", "TooManyLots",
    "OverAuthorized", "ZeroAmount", "NotARaise", "BidNotActive", "RefundTooLarge", "NotFound",
)  # names as in program/programs/mandate-vault/src/errors.rs; NotFound is the mock's own


class ChainError(Exception):
    """A call the program rejected. `code` is one of ERROR_CODES."""

    def __init__(self, code: str, message: str = ""):
        super().__init__(f"{code}: {message}" if message else code)
        self.code = code


class BidAuth(BaseModel):
    mandate: str
    lotId: str
    amount: int
    status: Literal["active", "released", "settled"]
    cosigned: bool


class ChainClient(Protocol):
    def get_mandate(self, address: str) -> MandateView: ...
    def bid_auth(self, mandate: str, lot_id: str) -> BidAuth | None: ...
    def authorize_bid(self, mandate: str, lot_id: str, amount_units: int, *, cosigned: bool = False) -> str: ...
    def release_bid(self, mandate: str, lot_id: str) -> str: ...
    def settle_lot(self, mandate: str, lot_id: str, final_amount_units: int, payment_ref: str = "") -> str: ...
    def set_audit_root(self, mandate: str, root_hex: str) -> str: ...


class MockChain:
    """MOCK of the Anchor program, in memory. Not Solana. See the module docstring.

    Every method checks all its rules BEFORE it changes anything, so a rejected call leaves
    the mandate and the bid authorizations exactly as they were.
    """

    def __init__(self, now: Callable[[], int] | None = None):
        self.now: Callable[[], int] = now or (lambda: int(time.time()))
        self._lock = threading.RLock()
        self._mandates: dict[str, MandateView] = {}
        self._auths: dict[tuple[str, str], BidAuth] = {}
        self._audit_roots: dict[str, str] = {}
        self._payment_refs: dict[tuple[str, str], str] = {}

    # ---- test / demo helpers (the real program has its own instructions for these) ----

    def create_mandate(self, **fields) -> MandateView:
        """Create a mandate record. Fills only identity fields and the expiry (24h) when
        missing; the money limits, landedCostLimitTetri and fxUsdGel must be given."""
        with self._lock:
            fields.setdefault("address", "MOCKmandate" + secrets.token_hex(8))
            fields.setdefault("user", "MOCKuser")
            fields.setdefault("agent", "MOCKagent")
            fields.setdefault("merchant", "MOCKmerchant")
            fields.setdefault("rail", "solana")
            fields.setdefault("expiresAt", self.now() + 24 * 3600)
            mandate = MandateView(**fields)
            if mandate.address in self._mandates:
                raise ValueError(f"mandate {mandate.address} already exists")
            self._mandates[mandate.address] = mandate
            return mandate.model_copy(deep=True)

    def revoke(self, address: str) -> str:
        with self._lock:
            self._mandate(address).revoked = True
            return self._sig()

    def record_refund(self, mandate: str, amount: int) -> str:
        with self._lock:
            m = self._mandate(mandate)
            self._non_negative(amount)
            if amount > m.spent:
                raise ChainError("RefundTooLarge", "refund is larger than the amount spent")
            m.spent -= amount
            return self._sig()

    def audit_root(self, address: str) -> str | None:
        with self._lock:
            self._mandate(address)
            return self._audit_roots.get(address)

    def payment_ref(self, mandate: str, lot_id: str) -> str | None:
        with self._lock:
            return self._payment_refs.get((mandate, lot_id))

    # ---- ChainClient ----

    def get_mandate(self, address: str) -> MandateView:
        with self._lock:
            return self._mandate(address).model_copy(deep=True)

    def bid_auth(self, mandate: str, lot_id: str) -> BidAuth | None:
        with self._lock:
            auth = self._auths.get((mandate, lot_id))
            return auth.model_copy() if auth else None

    def authorize_bid(self, mandate: str, lot_id: str, amount_units: int, *, cosigned: bool = False) -> str:
        with self._lock:
            m = self._mandate(mandate)
            self._non_negative(amount_units)
            auth = self._auths.get((mandate, lot_id))
            # checks first, same rules as the program
            if m.revoked:
                raise ChainError("Revoked", "mandate is revoked")
            if self.now() >= m.expiresAt:
                raise ChainError("Expired", "mandate has expired")
            # same checks, in the same order, as `authorize` in the program's lib.rs
            if amount_units <= 0:
                raise ChainError("ZeroAmount", "amount must be above zero")
            if amount_units > m.maxPerLot and not cosigned:
                raise ChainError("OverPerLot", "amount is above the per-lot limit; needs the user's co-signature")
            if m.lotsWon >= m.maxLots:
                raise ChainError("TooManyLots", "the mandate's lot count is used up")
            if auth is not None and auth.status == "settled":
                raise ChainError("BidNotActive", "this lot is already settled")
            existing = auth.amount if auth is not None and auth.status == "active" else 0
            if amount_units <= existing:
                raise ChainError("NotARaise", "an authorization can only be raised; release it to lower it")
            delta = amount_units - existing
            if m.spent + m.reserved + delta > m.totalCap:  # a co-signature never lifts this
                raise ChainError("OverTotalCap", "amount does not fit in the mandate's total cap")
            # all checks passed: mutate
            m.reserved += delta
            self._auths[(mandate, lot_id)] = BidAuth(
                mandate=mandate, lotId=lot_id, amount=amount_units, status="active", cosigned=cosigned
            )
            return self._sig()

    def release_bid(self, mandate: str, lot_id: str) -> str:
        with self._lock:
            m = self._mandate(mandate)
            auth = self._active_auth(mandate, lot_id)
            m.reserved -= auth.amount
            auth.status = "released"
            return self._sig()

    def settle_lot(self, mandate: str, lot_id: str, final_amount_units: int, payment_ref: str = "") -> str:
        with self._lock:
            m = self._mandate(mandate)
            self._non_negative(final_amount_units)
            if self.now() >= m.expiresAt:  # a won lot can be paid after revoke, not after expiry
                raise ChainError("Expired", "mandate has expired")
            auth = self._active_auth(mandate, lot_id)
            if final_amount_units <= 0:
                raise ChainError("ZeroAmount", "amount must be above zero")
            if final_amount_units > auth.amount:
                raise ChainError("OverAuthorized", "final amount is above the authorized amount")
            if m.lotsWon >= m.maxLots:
                raise ChainError("TooManyLots", "the mandate's lot count is used up")
            m.spent += final_amount_units
            m.reserved -= auth.amount
            m.lotsWon += 1
            auth.status = "settled"
            self._payment_refs[(mandate, lot_id)] = payment_ref
            return self._sig()

    def set_audit_root(self, mandate: str, root_hex: str) -> str:
        with self._lock:
            self._mandate(mandate)
            self._audit_roots[mandate] = root_hex
            return self._sig()

    # ---- internals ----

    def _mandate(self, address: str) -> MandateView:
        m = self._mandates.get(address)
        if m is None:
            raise ChainError("NotFound", f"no mandate at {address}")
        return m

    def _active_auth(self, mandate: str, lot_id: str) -> BidAuth:
        auth = self._auths.get((mandate, lot_id))
        if auth is None:
            raise ChainError("NotFound", f"no bid authorization for lot {lot_id}")
        if auth.status != "active":
            raise ChainError("BidNotActive", f"bid authorization is {auth.status}")
        return auth

    @staticmethod
    def _non_negative(amount: int) -> None:
        # The program takes a u64, so a negative amount cannot even be sent.
        if not isinstance(amount, int) or isinstance(amount, bool) or amount < 0:
            raise ValueError("amount must be a non-negative integer of USDC base units")

    @staticmethod
    def _sig() -> str:
        # MOCK signature: the prefix makes sure nobody takes it for a devnet signature.
        # "mock_" is the prefix the auction's chain mock mode accepts in pay_order (API.md section 9).
        return "mock_" + secrets.token_hex(20)


_NEEDS_IDL = "needs the Anchor IDL and program id from Akaki"


class SolanaChain:
    """PLACEHOLDER for the real devnet client. Nothing here works yet, on purpose."""

    def get_mandate(self, address: str) -> MandateView:
        raise NotImplementedError(_NEEDS_IDL)

    def bid_auth(self, mandate: str, lot_id: str) -> BidAuth | None:
        raise NotImplementedError(_NEEDS_IDL)

    def authorize_bid(self, mandate: str, lot_id: str, amount_units: int, *, cosigned: bool = False) -> str:
        raise NotImplementedError(_NEEDS_IDL)

    def release_bid(self, mandate: str, lot_id: str) -> str:
        raise NotImplementedError(_NEEDS_IDL)

    def settle_lot(self, mandate: str, lot_id: str, final_amount_units: int, payment_ref: str = "") -> str:
        raise NotImplementedError(_NEEDS_IDL)

    def set_audit_root(self, mandate: str, root_hex: str) -> str:
        raise NotImplementedError(_NEEDS_IDL)


_chain: ChainClient | None = None
_chain_lock = threading.Lock()


def get_chain() -> ChainClient:
    """One shared client per process: MockChain when CHAIN_MODE=mock, SolanaChain otherwise."""
    global _chain
    with _chain_lock:
        if _chain is None:
            _chain = MockChain() if settings().chain_mode == "mock" else SolanaChain()
        return _chain
