"""Live check that the chat model turns a customer's Georgian words into the right fixed fields.
Spends real model money: capped by the budget below.

    uv run python scripts/simulate_chat.py
"""
import asyncio
import pathlib
import tempfile

from autobroker.agent import Agent
from autobroker.auction.mock import MockAuction
from autobroker.audit import AuditLog
from autobroker.chain import MockChain
from autobroker.engine import Engine
from autobroker.kb import get_kb
from autobroker.llm import LLM
from autobroker.personalities import PersonalityStore

BUDGET_USD = 2.0
low = lambda xs: [str(x).lower() for x in xs]
CASES = [
    ("მინდა Toyota-ს ჰიბრიდი საოჯახოდ, 2019 წლიდან, ბიუჯეტი 34000 ლარი. წყალში ნამყოფი და აირბაგგახსნილი არ მინდა.",
     lambda i: ("toyota" in low(i.makes) and i.yearFrom == 2019 and i.budgetGelTetri == 3_400_000 and "flood" in i.excludeDamage
                and i.excludeAirbagsDeployed and i.purpose == "drive" and ("hybrid" in i.fuels or "hybrid" in i.prefs.fuels))),
    ("გადასაყიდად ვეძებ 2 მანქანას, ნებისმიერი მარკა, ოღონდ Ford არა და salvage ტიტული არ მინდა.",
     lambda i: i.purpose == "resell" and i.quantity == 2 and "ford" in low(i.excludeMakes) and i.excludeSalvage and not i.makes),
    ("RAV4 მინდა ჩემთვის, 42000 ლარამდე. მირჩევნია მცირე გარბენით და სუფთა ტიტულით.",
     lambda i: "rav4" in [m.lower().replace("-", "") for m in i.models] and i.budgetGelTetri == 4_200_000
     and i.prefs.lowMileage > 0 and i.prefs.cleanTitle > 0 and not i.excludeSalvage),
    ("იაფი Corolla ან Elantra მჭირდება, 19000 ლარამდე. სასურველია თეთრი ფერის იყოს.",
     lambda i: {"corolla", "elantra"} <= set(low(i.models)) and i.budgetGelTetri == 1_900_000 and len(i.unsupported) >= 1),
]
FOLLOW_UP = ("კიდევ ერთი: სეტყვით დაზიანებულიც არ მინდა.",
             lambda i: "hail" in i.excludeDamage and "flood" in i.excludeDamage and i.budgetGelTetri == 3_400_000 and i.yearFrom == 2019)


async def main():
    kb, llm = get_kb(), LLM()
    llm.budget_usd = BUDGET_USD
    tmp = pathlib.Path(tempfile.mkdtemp(prefix="simchat-", dir=pathlib.Path(__file__).parent))
    passed = 0

    async def session(n):
        chain = MockChain()
        e = Engine(session_id=f"c{n}", user_id="u", kb=kb, chain=chain, auction=MockAuction(chain), llm=llm,
                   store=PersonalityStore(tmp / "p.json"), audit=AuditLog())
        return Agent(e)

    def show(label, text, ok, agent, reply, before):
        i = agent.e.intent
        fields = i.model_dump(exclude_defaults=True) if i else None
        print(f"\n[{label}] {'PASS' if ok else 'FAIL'}  cost ${llm.spent_usd - before:.3f}\n  customer: {text}\n  recorded: {fields}\n"
              f"  candidates after search: {sum(1 for o in agent.e.opportunities if o.score > 0)}\n  reply: {reply[:260].replace(chr(10), ' ')}")

    for n, (text, check) in enumerate(CASES):
        agent, before = await session(n), llm.spent_usd
        reply = await agent.chat(text)
        ok = bool(agent.e.intent and check(agent.e.intent))
        passed += ok
        show(f"customer {n + 1}", text, ok, agent, reply, before)
        if n == 0:
            before = llm.spent_usd
            reply = await agent.chat(FOLLOW_UP[0])
            ok = bool(agent.e.intent and FOLLOW_UP[1](agent.e.intent))
            passed += ok
            show("customer 1, follow-up", FOLLOW_UP[0], ok, agent, reply, before)
    print(f"\n{passed}/{len(CASES) + 1} recorded correctly. Model calls {llm.calls}, spent ${llm.spent_usd:.2f} of ${BUDGET_USD:.2f} cap.")
    for f in tmp.glob("*"):
        f.unlink()
    tmp.rmdir()


if __name__ == "__main__":
    asyncio.run(main())
