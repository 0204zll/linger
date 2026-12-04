import { localModelsMessages as m } from "./local-models.messages";

/** Label for a kit download source field. Unknown values stay hidden. */
export function downloadSourceMessage(source: string | undefined) {
  switch (source) {
    case "modelscope":
      return m.downloadSourceModelscope;
    case "huggingface":
      return m.downloadSourceHuggingface;
    case "custom":
      return m.downloadSourceCustom;
    default:
      return undefined;
  }
}
