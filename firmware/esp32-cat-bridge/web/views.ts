// The QSO views for the bridge's /ft8 (doc/plans/web-app-ui/PLAN.md, phase 2): the web app's
// globe (src/lib/views/globe), the flat map's QSO lines (src/lib/views/flatmap) and the QSO book
// (src/lib/models/qsos.ts), built into spiffs_data/ui/views.js by `npm run build:bridge-views`.
// ui/globe.js is the page's side of them: the controls, the QSO list and the hooks into ftmap.js.
import { GlobeView } from '../../../src/lib/views/globe/GlobeView';
import { QsoOverlay } from '../../../src/lib/views/flatmap/QsoOverlay';
import { QsoBook, STEP_LABEL } from '../../../src/lib/models/qsos';
import { SOURCES, STYLES } from '../../../src/lib/views/globe/styles';

(self as unknown as { SDViews: unknown }).SDViews = { GlobeView, QsoOverlay, QsoBook, STEP_LABEL, SOURCES, STYLES };
