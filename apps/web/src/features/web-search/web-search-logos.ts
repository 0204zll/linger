import braveLogo from "./logos/brave.svg";
import exaLogo from "./logos/exa.svg";
import firecrawlLogo from "./logos/firecrawl.svg";
import tavilyLogo from "./logos/tavily.svg";

// Kept apart from the backend names so the chat's settled-card notices,
// which load with every Room, do not bundle the logos.
const logos: Partial<Record<string, string>> = {
  brave: braveLogo,
  exa: exaLogo,
  firecrawl: firecrawlLogo,
  tavily: tavilyLogo,
};

/** The bundled logo of an active search backend; direct and retired backends have none. */
export function webSearchBackendLogo(id: string): string | undefined {
  return logos[id];
}
