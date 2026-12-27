// The globe's online map styles: tiles this browser loads from the internet (no key or account),
// all painted on the ground. Two projections: NASA GIBS's EPSG:4326 tiles (512 px in lat/lon,
// level 3 is 10 × 5 tiles of 36°, each level after halves that) and Web Mercator tiles (256 px,
// 2^z × 2^z: Esri, OpenStreetMap).
export type TileUrl = (z: number, x: number, y: number) => string;

const GIBS = 'https://gibs.earthdata.nasa.gov/wmts/epsg4326/best/';
const gibs = (l: string): TileUrl => (z, x, y) => `${GIBS}${l}/${z}/${y}/${x}.${l.includes('Black') ? 'png' : 'jpeg'}`;
export const DAY = gibs('BlueMarble_ShadedRelief_Bathymetry/default/default/500m');
export const TERRAIN = gibs('ASTER_GDEM_Color_Shaded_Relief/default/default/31.25m');
export const NIGHT = gibs('VIIRS_Black_Marble/default/2016-01-01/500m');
const ESRI = 'https://server.arcgisonline.com/ArcGIS/rest/services/';
const esri = (l: string): TileUrl => (z, x, y) => `${ESRI}${l}/MapServer/tile/${z}/${y}/${x}`;
export const NAMES = esri('Reference/World_Boundaries_and_Places');
export const ROADS = esri('Reference/World_Transportation');
export const OSM: TileUrl = (z, x, y) => `https://tile.openstreetmap.org/${z}/${x}/${y}.png`;

export interface TileSet {
  /** lat/lon (GIBS) rather than Web Mercator */
  eq?: boolean;
  tile: TileUrl;
  /** the base picture's level */
  z?: number;
  /** the base picture's colour before its tiles come */
  fill?: string;
}
export interface DetailSet extends TileSet {
  /** its last level */
  max: number;
  /** from how many pixels a degree it starts */
  from: number;
  /** sized by device pixels (imagery) or CSS pixels (a map's lettering keeps its size) */
  dpr?: boolean;
}
export interface GlobeStyle {
  label: string;
  base: TileSet;
  det: DetailSet;
  names?: TileUrl;
  roads?: TileUrl;
  /** the flat map's dark filter on it */
  flt?: boolean;
  /** muted for the dark page */
  tone: number;
  /** how dark by night */
  nk: number;
  /** as close as its tiles stay sharp (camera distance, 1 = the ground) */
  minD: number;
  credit: string;
}

export type GlobeSource = 'web' | 'terrain' | 'map' | 'off';

export const STYLES: Record<Exclude<GlobeSource, 'off'>, GlobeStyle> = {
  web: {
    label: 'Satellite', base: { eq: true, tile: DAY }, det: { tile: esri('World_Imagery'), max: 16, from: 13, dpr: true }, names: NAMES, roads: ROADS,
    tone: 0.8, nk: 0.2, minD: 1.0006, credit: 'Imagery: Esri World Imagery, NASA GIBS (Blue Marble, Black Marble) · names, borders, roads: Esri',
  },
  terrain: {
    label: 'Terrain', base: { eq: true, tile: TERRAIN }, det: { eq: true, tile: TERRAIN, max: 11, from: 13, dpr: true }, names: NAMES, roads: ROADS,
    tone: 0.7, nk: 0.2, minD: 1.006, credit: 'Relief: NASA GIBS (ASTER GDEM, Black Marble) · names, borders, roads: Esri',
  },
  // Streets: OpenStreetMap at the levels Leaflet would pick (CSS pixels), darkened by the flat
  // map's own filter, so the detail comes as it does there
  map: {
    label: 'Streets', base: { tile: OSM, z: 2, fill: '#aad3df' }, det: { tile: OSM, max: 18, from: 0 }, flt: true,
    tone: 1, nk: 0.5, minD: 1.0006, credit: 'Map: © OpenStreetMap contributors · night lights: NASA GIBS Black Marble',
  },
};

export const SOURCES: { v: GlobeSource; label: string }[] = [
  { v: 'web', label: 'Satellite' }, { v: 'terrain', label: 'Terrain' }, { v: 'map', label: 'Streets' }, { v: 'off', label: 'Outline' },
];

/** A GIBS level's tile size, degrees. */
export const tileDeg = (z: number) => (z >= 3 ? 36 / 2 ** (z - 3) : [288, 144, 72][z]);
export const tileCols = (z: number) => Math.ceil(360 / tileDeg(z));
export const tileRows = (z: number) => Math.ceil(180 / tileDeg(z));
