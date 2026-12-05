"""How each source site names our target models and part categories."""

# myauto.ge: (make, model) -> (man_id, [model_ids]). Looked up from the site's own model list.
MYAUTO_IDS: dict[tuple[str, str], tuple[int, list[int]]] = {
    ("Toyota", "Prius"): (41, [1124]),
    ("Toyota", "Camry"): (41, [1089]),
    ("Toyota", "Corolla"): (41, [1094]),
    ("Toyota", "RAV4"): (41, [1128]),
    ("Toyota", "Aqua"): (41, [1764]),
    ("Hyundai", "Elantra"): (16, [1556]),
    ("Hyundai", "Sonata"): (16, [406]),
    ("Hyundai", "Tucson"): (16, [410]),
    ("Ford", "Fusion"): (12, [319]),
    ("Subaru", "Forester"): (39, [1043]),
    ("Honda", "CR-V"): (14, [350]),
    ("Honda", "Fit"): (14, [355]),
    ("Kia", "Sportage"): (20, [471]),
    ("Kia", "Optima"): (20, [1552]),
    ("Volkswagen", "Jetta"): (42, [1157]),
    ("Volkswagen", "Passat"): (42, [1163]),
    ("Mercedes-Benz", "C-Class"): (25, [605, 608, 609, 613, 1591, 1630, 1809]),
    ("Mercedes-Benz", "E-Class"): (25, [648, 649, 650, 653, 658, 660, 661, 2081, 2368, 17993]),
    ("BMW", "X5"): (3, [103]),
    ("Tesla", "Model 3"): (155, [4334]),
}

# Fields kept from a myauto.ge listing. Anything not listed here (seller name, phone, VIN,
# description, map position, ...) is dropped inside the browser.
MYAUTO_KEEP = [
    "car_id", "man_id", "model_id", "man_name", "model_name", "prod_year", "engine_volume",
    "fuel_type_id", "gear_type_id", "drive_type_id", "car_run_km", "price_usd", "price_value",
    "currency_id", "customs_passed", "right_wheel", "for_rent", "auction", "is_auction",
    "order_date", "category_id", "has_turbo", "vehicle_type",
]

# myparts.ge: (make, model) -> URL slug. Mercedes classes are resolved at run time (see collect.py).
MYPARTS_SLUGS: dict[tuple[str, str], str] = {
    ("Toyota", "Prius"): "toyota/prius",
    ("Toyota", "Camry"): "toyota/camry",
    ("Toyota", "Corolla"): "toyota/corolla",
    ("Toyota", "RAV4"): "toyota/rav-4",
    ("Toyota", "Aqua"): "toyota/aqua",
    ("Hyundai", "Elantra"): "hyundai/elantra",
    ("Hyundai", "Sonata"): "hyundai/sonata",
    ("Hyundai", "Tucson"): "hyundai/tucson",
    ("Ford", "Fusion"): "ford/fusion",
    ("Subaru", "Forester"): "subaru/forester",
    ("Honda", "CR-V"): "honda/cr-v",
    ("Honda", "Fit"): "honda/fit",
    ("Kia", "Sportage"): "kia/sportage",
    ("Kia", "Optima"): "kia/optima",
    ("Volkswagen", "Jetta"): "volkswagen/jetta",
    ("Volkswagen", "Passat"): "volkswagen/passat",
    ("BMW", "X5"): "bmw/x5",
    ("Tesla", "Model 3"): "tesla/model-3",
}

# myparts.ge category path under /ka/nawilebi/manqana/, keyed by the part name load_myparts.py expects.
MYPARTS_CATEGORIES: dict[str, str] = {
    "front_bumper": "bamperi-da-komponentebi/tsina-bamperi",
    "rear_bumper": "bamperi-da-komponentebi/ukana-bamperi",
    "hood": "kapoti-da-komponentebi/kapoti",
    "headlight": "mashuqebi-farebi/tsina-fari",
    "taillight": "mashuqebi-farebi/ukana-fari",
    "fender": "frta-da-komponentebi/frta",
    "door": "kari-da-komponentebi/kari",
    "trunk_lid": "sabarguli-da-komponentebi/sabargulis-khufi-kari-bagazhniki",
    "windshield": "saqare-mina-da-satsmendi-sistema/tsina-saqare-mina",
    "condenser": "konditsioneri-da-gamatbobeli/konditsioneris-radiatori",
    "suspension": "dakidebis-sistema/amortizatori",
    "radiator": "gagrilebis-sistema/tsylis-radiatori",
    "radiator_support": "dzaris-natsilebi/radiatoris-paneli",
    "airbag": "interieri/usafrtkhoebis-balishebi",
}
