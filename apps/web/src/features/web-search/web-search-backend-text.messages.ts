import { defineMessages } from "@/i18n/messages";

/**
 * The descriptions and free use TeamHub's web search catalog gives each
 * backend, worded on the client by backend id.
 */
export const webSearchBackendTextMessages = defineMessages(
  "webSearchBackendText",
  {
    descriptionTavily: "The real-time search engine for AI agents.",
    descriptionBrave:
      "Enterprise-grade web search API with an index of 40+ billion pages.",
    descriptionFirecrawl: "Web data API for AI agents.",
    descriptionExa: "Search API for AI agents that need real-time web data.",
    descriptionDirect: "Reads pages from the Agent's own computer.",
    freeTierTavily: "1,000 free API credits every month.",
    freeTierBrave:
      "$5 of free credit every month; sign-up needs a credit card.",
    freeTierFirecrawl: "1,000 free credits every month.",
    freeTierExa: "$10 of free credit every month; no card needed.",
  },
);
