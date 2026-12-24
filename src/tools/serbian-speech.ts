export function isSerbian(text: string): boolean {
  return /[čćžšđђјљњћџ]|\b(?:zdravo|cuje|cujem|jesi|mozes|dobrodosli|nisam|jeste|odgovor|preuzmi|ćao|cao|dobar dan|dobro jutro|hvala|naravno|razumem|srpski|srpskom|kako|mogu|moze|molim|izvoli|nema problema|tu sam|da li|samo|dobro|danas|lepo|jesam|uvek|pozdrav|slobodno|spremna|vidimo se|drago mi je)\b|(?:здраво|хвала|добар|како|српски|могу|молим|разумем|добро|наравно|да ли|поздрав|данас|ту сам)/iu.test(text.replace(/Dušan(e)?/giu, ''));
}
