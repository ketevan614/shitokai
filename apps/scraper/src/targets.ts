// The 20 models the knowledge base covers (brief section 9.2), years 2012-2022.
export const YEAR_FROM = 2012;
export const YEAR_TO = 2022;

export interface Target {
  make: string;
  model: string;
  bodyType: "sedan" | "hatchback" | "suv";
  aliases: string[]; // Georgian and Latin spellings seen in ads
}

export const TARGETS: Target[] = [
  { make: "Toyota", model: "Prius", bodyType: "hatchback", aliases: ["პრიუსი", "priusi", "prius"] },
  { make: "Toyota", model: "Camry", bodyType: "sedan", aliases: ["კამრი", "kamri", "camry"] },
  { make: "Toyota", model: "Corolla", bodyType: "sedan", aliases: ["კოროლა", "korola", "corolla"] },
  { make: "Toyota", model: "RAV4", bodyType: "suv", aliases: ["რავ4", "რავ 4", "rav4", "rav 4"] },
  { make: "Toyota", model: "Aqua", bodyType: "hatchback", aliases: ["აკვა", "akva", "aqua"] },
  { make: "Hyundai", model: "Elantra", bodyType: "sedan", aliases: ["ელანტრა", "elantra"] },
  { make: "Hyundai", model: "Sonata", bodyType: "sedan", aliases: ["სონატა", "sonata"] },
  { make: "Hyundai", model: "Tucson", bodyType: "suv", aliases: ["ტუსონი", "ტუქსონი", "tucson", "tuson"] },
  { make: "Ford", model: "Fusion", bodyType: "sedan", aliases: ["ფუჟენი", "ფიუჟენი", "fusion"] },
  { make: "Subaru", model: "Forester", bodyType: "suv", aliases: ["ფორესტერი", "forester"] },
  { make: "Honda", model: "CR-V", bodyType: "suv", aliases: ["სრვ", "ცრვ", "crv", "cr-v"] },
  { make: "Honda", model: "Fit", bodyType: "hatchback", aliases: ["ფიტი", "fit"] },
  { make: "Kia", model: "Sportage", bodyType: "suv", aliases: ["სპორტეიჯი", "სპორტაჟი", "sportage"] },
  { make: "Kia", model: "Optima", bodyType: "sedan", aliases: ["ოპტიმა", "optima"] },
  { make: "Volkswagen", model: "Jetta", bodyType: "sedan", aliases: ["ჯეტა", "jetta"] },
  { make: "Volkswagen", model: "Passat", bodyType: "sedan", aliases: ["პასატი", "passat"] },
  { make: "Mercedes-Benz", model: "C-Class", bodyType: "sedan", aliases: ["ც კლასი", "c class", "c-class"] },
  { make: "Mercedes-Benz", model: "E-Class", bodyType: "sedan", aliases: ["ე კლასი", "e class", "e-class"] },
  { make: "BMW", model: "X5", bodyType: "suv", aliases: ["იქს 5", "x5"] },
  { make: "Tesla", model: "Model 3", bodyType: "sedan", aliases: ["მოდელ 3", "model 3", "model3"] },
];
