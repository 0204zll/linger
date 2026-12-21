import { useEffect, useMemo, useState } from "react";
import {
  getTranslation,
  isLanguage,
  loadTranslation,
  sourceTranslation,
  type Translate,
} from "@/i18n/language";
import { pageFields } from "./knowledge-page-fields";

/** Stored markers are English on untagged pages. A UI switch never changes them. */
export function useKnowledgeTranslation(markdown: string): Translate {
  const language = useMemo(() => pageFields(markdown).language, [markdown]);
  const [loaded, setLoaded] = useState(getTranslation);
  useEffect(() => {
    if (
      !isLanguage(language) ||
      language === sourceTranslation.language ||
      loaded.language === language
    )
      return;
    let active = true;
    void loadTranslation(language)
      .then((next) => {
        if (active) setLoaded(next);
      })
      .catch(() => {
        // Keep the source labels if the catalog is unavailable.
      });
    return () => {
      active = false;
    };
  }, [language, loaded.language]);
  return loaded.language === language ? loaded.t : sourceTranslation.t;
}
