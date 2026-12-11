import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PresentationViewer, readTextAsset } from "unslide/react";
import { spikeReportData } from "./data.js";
import { SpikeReport } from "./report.js";

const sourceDirectory = dirname(fileURLToPath(import.meta.url));
const styles = await readTextAsset(resolve(sourceDirectory, "styles.css"));

export default (
  <html lang="en">
    <head>
      <meta charSet="utf-8" />
      <meta name="unslide-protocol" content="1" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>{`${spikeReportData.company} — ${spikeReportData.period}`}</title>
      <style>{styles}</style>
    </head>
    <body>
      <SpikeReport data={spikeReportData} />
      <PresentationViewer documentId="e5ff3730-3522-4d75-87eb-7e3dea62c715" />
    </body>
  </html>
);
