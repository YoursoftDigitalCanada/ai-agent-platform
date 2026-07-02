export const supportedTimezones = [
  { country: "CA", value: "America/Vancouver", label: "Canada — Pacific (Vancouver)" },
  { country: "CA", value: "America/Edmonton", label: "Canada — Mountain (Edmonton)" },
  { country: "CA", value: "America/Regina", label: "Canada — Saskatchewan (Regina)" },
  { country: "CA", value: "America/Winnipeg", label: "Canada — Central (Winnipeg)" },
  { country: "CA", value: "America/Toronto", label: "Canada — Eastern (Toronto)" },
  { country: "CA", value: "America/Halifax", label: "Canada — Atlantic (Halifax)" },
  { country: "CA", value: "America/St_Johns", label: "Canada — Newfoundland (St. John’s)" },
  { country: "IN", value: "Asia/Kolkata", label: "India — IST (Kolkata)" },
] as const;

export function timezonesForCountry(country?: string | null) {
  const matches = supportedTimezones.filter((timezone) => timezone.country === country);
  return matches.length ? matches : supportedTimezones;
}

export function timezoneOptions(country?: string | null) {
  return timezonesForCountry(country).map(
    (timezone) => [timezone.value, timezone.label] as [string, string],
  );
}
