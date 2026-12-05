"""The 20 models the knowledge base covers (brief section 9.2), years 2012-2022."""
from dataclasses import dataclass

YEAR_FROM = 2012
YEAR_TO = 2022


@dataclass(frozen=True)
class Target:
    make: str
    model: str
    body_type: str  # sedan | hatchback | suv
    aliases: tuple[str, ...]  # Georgian and Latin spellings seen in ads


TARGETS: list[Target] = [
    Target("Toyota", "Prius", "hatchback", ("პრიუსი", "priusi", "prius")),
    Target("Toyota", "Camry", "sedan", ("კამრი", "kamri", "camry")),
    Target("Toyota", "Corolla", "sedan", ("კოროლა", "korola", "corolla")),
    Target("Toyota", "RAV4", "suv", ("რავ4", "რავ 4", "rav4", "rav 4")),
    Target("Toyota", "Aqua", "hatchback", ("აკვა", "akva", "aqua")),
    Target("Hyundai", "Elantra", "sedan", ("ელანტრა", "elantra")),
    Target("Hyundai", "Sonata", "sedan", ("სონატა", "sonata")),
    Target("Hyundai", "Tucson", "suv", ("ტუსონი", "ტუქსონი", "tucson", "tuson")),
    Target("Ford", "Fusion", "sedan", ("ფუჟენი", "ფიუჟენი", "fusion")),
    Target("Subaru", "Forester", "suv", ("ფორესტერი", "forester")),
    Target("Honda", "CR-V", "suv", ("სრვ", "ცრვ", "crv", "cr-v")),
    Target("Honda", "Fit", "hatchback", ("ფიტი", "fit")),
    Target("Kia", "Sportage", "suv", ("სპორტეიჯი", "სპორტაჟი", "sportage")),
    Target("Kia", "Optima", "sedan", ("ოპტიმა", "optima")),
    Target("Volkswagen", "Jetta", "sedan", ("ჯეტა", "jetta")),
    Target("Volkswagen", "Passat", "sedan", ("პასატი", "passat")),
    Target("Mercedes-Benz", "C-Class", "sedan", ("ც კლასი", "c class", "c-class")),
    Target("Mercedes-Benz", "E-Class", "sedan", ("ე კლასი", "e class", "e-class")),
    Target("BMW", "X5", "suv", ("იქს 5", "x5")),
    Target("Tesla", "Model 3", "sedan", ("მოდელ 3", "model 3", "model3")),
]
