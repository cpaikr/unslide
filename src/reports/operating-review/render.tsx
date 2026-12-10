import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PresentationViewer, readTextAsset } from "unslide/react";
import { operatingReviewData } from "./data.js";
import { OperatingReview } from "./report.js";

const sourceDirectory = dirname(fileURLToPath(import.meta.url));
const styles = await readTextAsset(resolve(sourceDirectory, "styles.css"));

export default (
  <html lang="en">
    <head>
      <meta charSet="utf-8" />
      <meta name="unslide-protocol" content="1" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>{`${operatingReviewData.company} — ${operatingReviewData.period} Operating Review`}</title>
      <style>{styles}</style>
    </head>
    <body>
      <OperatingReview data={operatingReviewData} />
      <PresentationViewer documentId="a1efb411-4e05-4b06-b3de-11e4e44fab52" />
    </body>
  </html>
);
