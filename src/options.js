// Options controller.
// Batch submission is fully manual (no threshold), so there are no tunable
// settings here — this page just shows the fixed GCP target for reference.

import { PROJECT_ID, REGION, MODEL, BUCKET, DICT_PATH } from "./lib/constants.js";

document.getElementById("target").innerHTML = [
  ["project", PROJECT_ID],
  ["region", REGION],
  ["model", MODEL],
  ["bucket", BUCKET],
  ["dictionary", DICT_PATH],
]
  .map(([k, v]) => `<div>${k}: ${v}</div>`)
  .join("");
