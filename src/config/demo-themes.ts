export interface DemoBrandTheme {
  id: 'northline' | 'cityline' | 'hearthstone';
  category: string;
  name: string;
  logoUrl: string | null;
  monogram: string;
  primaryColor: string;
  accentColor: string;
  paperColor: string;
  inkColor: string;
  mutedColor: string;
  fontFamily: string;
  displayFont: string;
  websiteStyle: 'editorial' | 'urban' | 'residential';
  widgetStyle: 'refined' | 'confident' | 'welcoming';
  assistantName: string;
  welcomeMessage: string;
  tagline: string;
  headline: string;
  headlineAccent: string;
  description: string;
  location: string;
}

export const DEMO_BRAND_THEMES: readonly DemoBrandTheme[] = [
  {
    id: 'northline', category: 'Luxury real estate', name: 'Northline Property', logoUrl: null, monogram: 'N',
    primaryColor: '#243c35', accentColor: '#b88b55', paperColor: '#f3f1e9', inkColor: '#20312d', mutedColor: '#64716b',
    fontFamily: 'Arial, Helvetica, sans-serif', displayFont: "Georgia, 'Times New Roman', serif", websiteStyle: 'editorial', widgetStyle: 'refined',
    assistantName: 'Mira', welcomeMessage: 'Mira can help you take the next step. What are you looking for?', tagline: 'A considered way home',
    headline: 'Find your place', headlineAccent: 'in the right light.', description: 'A good move begins with the right conversation. Meet Mira, your Northline property assistant.', location: 'LONDON',
  },
  {
    id: 'cityline', category: 'Modern urban real estate', name: 'Cityline Realty', logoUrl: null, monogram: 'C',
    primaryColor: '#2458cf', accentColor: '#e6ff61', paperColor: '#f2f5fb', inkColor: '#17223a', mutedColor: '#65718a',
    fontFamily: "Arial, Helvetica, sans-serif", displayFont: "Arial, Helvetica, sans-serif", websiteStyle: 'urban', widgetStyle: 'confident',
    assistantName: 'Alex', welcomeMessage: 'Alex is here to make your next move easier. What would you like to find?', tagline: 'Your city. Your next move.',
    headline: 'Make room', headlineAccent: 'for what’s next.', description: 'From a better commute to a little more room, Alex helps you find a place that fits city life.', location: 'CITY COLLECTION',
  },
  {
    id: 'hearthstone', category: 'Family residential real estate', name: 'Hearthstone Homes', logoUrl: null, monogram: 'H',
    primaryColor: '#416b53', accentColor: '#d17c5c', paperColor: '#f5f2e8', inkColor: '#2b382e', mutedColor: '#6d796b',
    fontFamily: "'Trebuchet MS', Arial, sans-serif", displayFont: "Georgia, 'Times New Roman', serif", websiteStyle: 'residential', widgetStyle: 'welcoming',
    assistantName: 'Sam', welcomeMessage: 'Sam is here to help your family find a place to grow. What matters most to you?', tagline: 'Room to grow, space to belong.',
    headline: 'A little more', headlineAccent: 'room to grow.', description: 'Find the space for new routines, familiar faces, and all the moments that make a home.', location: 'NEIGHBORHOOD HOMES',
  },
] as const;

export function getDemoBrandTheme(id: string): DemoBrandTheme {
  return DEMO_BRAND_THEMES.find((theme) => theme.id === id) ?? DEMO_BRAND_THEMES[0];
}
