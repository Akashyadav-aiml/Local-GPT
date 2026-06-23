import ForexNewsConsole from "@/components/news/ForexNewsConsole";

export const metadata = {
  title: "Forex News · 4XBO",
};

// Operator console for the Forex News module: today's released high-impact
// economic events (scraped server-side into news_events) with an operator
// picker to dispatch selected events to curated WhatsApp groups. All sending
// goes through the existing sessionManager send path — this page never talks
// to Baileys directly.
export default function NewsBotPage() {
  return <ForexNewsConsole />;
}
