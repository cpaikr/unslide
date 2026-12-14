import { createElement, type ReactElement } from "react";
import { viewerScript } from "./viewer.js";

/** A synchronous report entry that receives no props. */
export type ReportComponent = () => ReactElement;
/** Supported default exports from a React report source module. */
export type ReportSource = ReactElement | ReportComponent;

export { default } from "react";
export { inlineAsset, readTextAsset } from "./assets.js";

export interface PresentationViewerProps {
  /**
   * Stable identity for this report's notes in browser storage. Generate it
   * once (for example, a UUID) and keep it as a literal in report source so
   * notes re-attach after rebuilds; independent reports need different IDs.
   */
  documentId: string;
}

/**
 * Optional presentation viewer. Place it inside `<body>`; it renders one inline
 * script that stays inactive until the reader presses P or opens the
 * `#present` URL fragment, and it never changes print, capture, or PDF output.
 */
export function PresentationViewer({ documentId }: PresentationViewerProps): ReactElement {
  if (typeof documentId !== "string" || documentId.trim() === "") {
    throw new Error("PresentationViewer requires a nonempty documentId string.");
  }
  return createElement("script", {
    // Names the document, so in-file save can refuse another report's file.
    "data-unslide-viewer": documentId,
    dangerouslySetInnerHTML: { __html: viewerScript({ documentId }) },
  });
}
