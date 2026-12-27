// The waterfall's shared pieces for the bridge's /band (doc/plans/web-app-ui/PLAN.md, phase 3): the
// web app's rolling UTC ruler and its labels (src/lib/views/waterfall), built into
// spiffs_data/ui/wf.js by `npm run build:bridge-wf`. ui/bandv.js draws its ruler with them and the
// FT decodes on the 2D waterfall, as the web app's waterfall does.
import { rulerTicks, paintTimeRuler, utcHms } from '../../../src/lib/views/waterfall/timeRuler';
import { paintLabels, senderOf, FT_TX_SECONDS } from '../../../src/lib/views/waterfall/labels';

(self as unknown as { SDWaterfall: unknown }).SDWaterfall = { rulerTicks, paintTimeRuler, utcHms, paintLabels, senderOf, FT_TX_SECONDS };
