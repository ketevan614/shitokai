"""Knowledge-base behaviour on the mock backend (no network, no Docker)."""
from autobroker.kb import HybridRows, KnowledgeBase, MockRows

kb = KnowledgeBase(MockRows())


def test_part_price_and_resale_for_prius_with_fallbacks():
    bumper = kb.part_price("Toyota", "Prius", 2016, "front_bumper")
    assert bumper is not None and bumper.note is None and bumper.n >= 3
    assert 15_000 <= bumper.low <= bumper.mid <= bumper.high <= 100_000  # 150-1000 GEL
    assert all(r.startswith("part_price:") for r in bumper.recordIds) and len(bumper.recordIds) == bumper.n

    resale = kb.resale_value("Toyota", "Prius", 2015, 2017, "hybrid")
    assert resale is not None and resale.n >= 3
    assert 2_500_000 <= resale.low <= resale.mid <= resale.high <= 4_200_000  # 25k-42k GEL
    assert all(r.startswith("resale_listing:") for r in resale.recordIds)

    # The fixture has no Corolla trunk lid: the figure comes from other sedans and says so.
    borrowed = kb.part_price("Toyota", "Corolla", 2016, "trunk_lid")
    assert borrowed is not None and borrowed.note == "body_type_fallback" and borrowed.n >= 1
    # No wheel rows for any hatchback: nothing to report.
    assert kb.part_price("Toyota", "Prius", 2016, "wheel") is None


def test_customs_matches_hand_calculation():
    # Rules (secondary sources, unverified; see source row 2). Excise per cc: 150 tetri at age 0-6,
    # 450 at age 7+; hybrid -60% of excise at age 0-6 only; import duty 5 tetri/cc + 5% per year of
    # age; flat fees 43000 (broker figures).
    # Prius 2016, 1800 cc, hybrid, in 2026 -> age 10 (no hybrid discount):
    #   excise 1800*450 = 810000; discount 0; duty 1800*5 = 9000 * 1.50 = 13500; fee 43000
    #   total = 810000 + 13500 + 43000 = 866500
    old_hybrid = kb.customs_cost(2016, 1800, "hybrid", now_year=2026)
    assert old_hybrid.parts == {"excise": 810000, "excise_discount": 0, "import_duty": 13500, "fee": 43000}
    assert old_hybrid.totalTetri == 866500 and len(old_hybrid.ruleIds) == 3
    # Prius 2021, 1800 cc, hybrid, in 2026 -> age 5:
    #   excise 1800*150 = 270000; discount -60% = -162000; duty 9000 * 1.25 = 11250; fee 43000
    #   total = 270000 - 162000 + 11250 + 43000 = 162250
    hybrid = kb.customs_cost(2021, 1800, "hybrid", now_year=2026)
    assert hybrid.parts == {"excise": 270000, "excise_discount": -162000, "import_duty": 11250, "fee": 43000}
    assert hybrid.totalTetri == 162250 and len(hybrid.ruleIds) == 4
    # Camry 2018, 2500 cc, petrol, in 2026 -> age 8:
    #   excise 2500*450 = 1125000; no discount; duty 2500*5 = 12500 * 1.40 = 17500; fee 43000
    #   total = 1125000 + 17500 + 43000 = 1185500
    petrol = kb.customs_cost(2018, 2500, "petrol", now_year=2026)
    assert petrol.totalTetri == 1185500 and petrol.parts["excise_discount"] == 0


def test_georgian_query_resolves_model_part_and_search():
    query = "პრიუსის წინა ბამპერი"
    model = kb.resolve_model_text(query)
    assert model is not None and (model.make, model.model) == ("Toyota", "Prius")
    assert kb.resolve_part(query) == "front_bumper"

    hits = kb.semantic_search(query, limit=5)
    assert hits and hits[0].modelId == model.id and hits[0].partCode == "front_bumper"
    assert hits[0].refTable == "part_price" and hits[0].untrusted is True
    assert [h.score for h in hits] == sorted((h.score for h in hits), reverse=True)


class _FakePrimary:
    """Stands in for Postgres: one model with different ids than the fixture, only resale + part ads."""
    backend = "pg"

    def models(self):
        return [{"id": 77, "make": "toyota", "model": "PRIUS", "body_type": "hatchback", "aliases": []}]

    def resale_rows(self, model_id):
        data = [(2016, 80_000, 3_000_000), (2016, 95_000, 2_950_000), (2016, 100_000, 2_900_000),
                (2016, 250_000, 2_000_000), (2016, 270_000, 1_950_000), (2016, 300_000, 1_900_000),
                (2015, 90_000, 2_800_000), (2017, 260_000, 2_100_000)]
        return [{"id": i, "model_id": 77, "year": y, "fuel": "hybrid", "odometer_km": km,
                 "price_tetri": p, "customs_cleared": True} for i, (y, km, p) in enumerate(data, 1)]

    def part_rows(self, model_id, part_code):
        return []

    def labor_rows(self, job_code):
        return []

    customs_rules = shipping_rows = fee_rules = labor_rows

    def latest_fx(self):
        return None

    def search_docs(self, *args):
        return []

    def part_titles(self):
        return [{"id": 5, "model_id": 77, "part_code": "front_bumper",
                 "title_ka": "პრიუსის წინა ბამპერი", "untrusted": True}]


def test_hybrid_kernel_resale_mock_labels_and_title_search():
    hybrid = HybridRows(_FakePrimary(), MockRows())
    k = KnowledgeBase(hybrid)
    low_km = k.resale_value("Toyota", "Prius", 2015, 2017, "hybrid", year=2016, odometer_km=90_000)
    high_km = k.resale_value("Toyota", "Prius", 2015, 2017, "hybrid", year=2016, odometer_km=260_000)
    assert low_km and high_km and low_km.mid > high_km.mid
    assert low_km.note and "kernel_weighted" in low_km.note and low_km.n < 8
    assert k.resale_sample_size("Toyota", "Prius") == 8

    labor = k.labor_price("paint_panel")  # primary table empty -> fixture rows, labelled
    assert labor and labor.note and "mock_data" in labor.note
    assert all(r.startswith("mock:labor_price:") for r in labor.recordIds)
    assert "labor_price" in hybrid.fallback_tables()

    hits = k.semantic_search("პრიუსის წინა ბამპერი", limit=3)  # kb_doc empty -> title fallback
    assert hits and hits[0].docId == -1 and hits[0].refId == 5 and hits[0].partCode == "front_bumper"
