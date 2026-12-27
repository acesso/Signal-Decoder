// The globe's WebGL2 programs (GlobeView.ts).
const H = '#version 300 es\nprecision highp float;\n';

/** The background: black and the atmosphere's glow round the globe's outline. */
export const BG = {
  vs: H + 'in vec2 a; void main() { gl_Position = vec4(a, 0.0, 1.0); }',
  fs: H + `uniform vec2 c; uniform float r; out vec4 o;
void main() { float d = length(gl_FragCoord.xy - c) / r; vec3 b = vec3(0.027, 0.035, 0.059);
  float g = d > 1.0 ? exp(-(d - 1.0) * 9.0) * 0.55 : 0.0; o = vec4(b + vec3(0.22, 0.42, 0.95) * g * 0.5, 1.0); }`,
  u: ['c', 'r'],
};

/** The globe: the base picture, the sharper patch, the night side and its lights, the names and
 *  roads, the Maidenhead grid, the grey line and a rim light. */
export const GLOBE = {
  vs: H + 'in vec3 a; in vec2 uv; uniform mat4 mvp; out vec3 n; out vec2 vuv; void main() { n = a; vuv = uv; gl_Position = mvp * vec4(a, 1.0); }',
  fs: H + `in vec3 n; in vec2 vuv; uniform sampler2D tex, ntex, dtex, otex, gtex; uniform vec3 sun, eye, pj; uniform float night, web, nk; uniform vec2 lights;
uniform vec3 on; uniform vec4 detB, ovB, gB; uniform float flt; out vec4 o;
const float PI = 3.14159265;
// a patch (premultiplied, transparent where its tiles are missing) at p, faded at its edges
vec4 sub(sampler2D t, vec4 b, vec2 p, vec2 g1, vec2 g2) {
  float u = p.x; if (u < b.x) u += 1.0;
  vec2 s = 1.0 / (b.zw - b.xy), d = (vec2(u, p.y) - b.xy) * s;
  if (d.x < 0.0 || d.y < 0.0 || d.x > 1.0 || d.y > 1.0) return vec4(0.0);
  vec2 e = min(d, 1.0 - d);
  return textureGrad(t, d, g1 * s, g2 * s) * smoothstep(0.0, 0.02, min(e.x, e.y));
}
// the flat map's CSS filter: invert(1) hue-rotate(180deg) brightness(.85) contrast(.9) saturate(.6)
vec3 darkMap(vec3 c) {
  c = 1.0 - c;
  c = clamp(vec3(dot(c, vec3(-0.574, 1.430, 0.144)), dot(c, vec3(0.426, 0.430, 0.144)), dot(c, vec3(0.426, 1.430, -0.856))), 0.0, 1.0);
  c = clamp((c * 0.85 - 0.5) * 0.9 + 0.5, 0.0, 1.0);
  const float s = 0.6;
  return clamp(vec3(dot(c, vec3(0.213 + 0.787 * s, 0.715 - 0.715 * s, 0.072 - 0.072 * s)), dot(c, vec3(0.213 - 0.213 * s, 0.715 + 0.285 * s, 0.072 - 0.072 * s)),
    dot(c, vec3(0.213 - 0.213 * s, 0.715 - 0.715 * s, 0.072 + 0.928 * s))), 0.0, 1.0);
}
void main() { vec3 N = normalize(n);
  float lat = asin(clamp(N.y, -1.0, 1.0)), la = clamp(lat, -1.4844, 1.4844);
  vec2 e = vec2(atan(N.x, N.z) / (2.0 * PI) + 0.5, 0.5 - lat / PI), m = vec2(e.x, 0.5 - log(tan(PI / 4.0 + la / 2.0)) / (2.0 * PI));
  vec2 gx = dFdx(vuv), gy = dFdy(vuv), k = vec2(1.0, 0.5 / max(cos(la), 0.02)), mx = gx * k, my = gy * k;
  vec3 c = pj.x > 0.5 ? textureGrad(tex, m, mx, my).rgb : textureGrad(tex, e, gx, gy).rgb;
  if (on.x > 0.0) { vec4 d = pj.y > 0.5 ? sub(dtex, detB, m, mx, my) : sub(dtex, detB, e, gx, gy); c = c * (1.0 - d.a) + d.rgb; }
  if (flt > 0.0) c = darkMap(c);
  if (web > 0.0) { float l = dot(c, vec3(0.299, 0.587, 0.114)); c = mix(vec3(l), c, 0.85) * web; }
  float d = dot(N, sun), day = smoothstep(-0.1, 0.1, d), dark = night * (1.0 - day) * (1.0 - 0.6 * lights.y);
  vec3 city = lights.x > 0.0 ? lights.x * max(textureGrad(ntex, e, gx, gy).rgb - 0.08, 0.0) * 1.6 * vec3(1.0, 0.9, 0.7) : vec3(0.0);
  c = mix(c, c * nk + city, dark);
  if (on.y > 0.0) { vec4 L = sub(otex, ovB, m, mx, my) * (1.0 - 0.3 * dark); c = c * (1.0 - L.a) + L.rgb; }
  if (on.z > 0.0) { vec4 G = sub(gtex, gB, m, mx, my); c = c * (1.0 - G.a) + G.rgb; }
  c += vec3(0.9, 0.45, 0.15) * 0.07 * night * (1.0 - smoothstep(0.0, 0.1, abs(d)));
  float f = 1.0 - max(dot(N, normalize(eye - N)), 0.0);
  c += vec3(0.25, 0.45, 0.95) * pow(f, 3.5) * 0.38; o = vec4(c, 1.0); }`,
  u: ['mvp', 'tex', 'ntex', 'dtex', 'otex', 'sun', 'eye', 'pj', 'night', 'web', 'nk', 'lights', 'on', 'detB', 'ovB', 'gtex', 'gB', 'flt'],
};

/** The QSO lines: a ribbon facing the camera, a bright core and a soft glow, lights running along
 *  it, a new QSO drawn up to its head from the caller. */
export const LINE = {
  vs: H + `in vec3 a; in vec3 nx; in vec2 ts; uniform mat4 mvp; uniform vec2 vp; uniform float wpx; out vec2 v;
void main() { vec4 p = mvp * vec4(a, 1.0), q = mvp * vec4(nx, 1.0);
  vec2 sp = p.xy / p.w * vp, sq = q.xy / q.w * vp, d = normalize(sq - sp + vec2(1e-6)), nn = vec2(-d.y, d.x);
  p.xy += nn * ts.y * wpx / vp * p.w; v = ts; gl_Position = p; }`,
  fs: H + `in vec2 v; uniform vec3 col; uniform float alpha, drift; uniform vec4 pul[6]; uniform vec3 grow; out vec4 o;
void main() { float s = v.y, core = exp(-s * s * 18.0), glow = exp(-s * s * 3.0);
  float b = (core * 0.9 + glow * 0.28) * alpha, l = 0.0;
  if (grow.y != 0.0) {
    float u = grow.y > 0.0 ? v.x : 1.0 - v.x, d = grow.x - u;
    if (d < 0.0) discard;
    b *= smoothstep(0.0, 0.05, d) * 0.6 + 0.4;
    l += 1.6 * exp(-d * d / 0.0006) * step(grow.x, 1.0) + 1.4 * grow.z * exp(-(1.0 - u) * (1.0 - u) / 0.0015);
  }
  for (int i = 0; i < 6; i++) { if (pul[i].z <= 0.0) continue; float d = (v.x - pul[i].x) * pul[i].y;
    l += pul[i].z * (d > 0.0 ? exp(-d * d / 0.00025) : exp(d / 0.09)); }
  if (drift >= 0.0) { float d = abs(v.x - drift); l += 0.35 * exp(-d * d / 0.002); }
  vec3 c = col * (b + l * (core * 1.8 + glow * 0.9)) + vec3(1.0) * l * core * 0.7; o = vec4(c, 1.0); }`,
  u: ['mvp', 'vp', 'wpx', 'col', 'alpha', 'drift', 'pul', 'grow'],
};

/** The dots: a station by its grid (solid), by its country (hollow), this station (white core). */
export const DOT = {
  // each sprite moved toward the camera by its own size (along its ray, so it stays in place on
  // screen): a flat sprite on a tilted ground would otherwise sink half into it
  vs: H + `in vec3 a; in vec4 c; in float k; uniform mat4 mvp; uniform vec3 eye; uniform float s, rw; out vec4 vc; out float vk;
void main() { vc = c; vk = k; vec3 p = a + normalize(eye - a) * rw; gl_Position = mvp * vec4(p, 1.0); gl_PointSize = s * (k > 1.5 ? 1.5 : 1.0); }`,
  fs: H + `in vec4 vc; in float vk; out vec4 o;
void main() { float r = length(gl_PointCoord - 0.5) * 2.0; if (r > 1.0) discard;
  float ring = smoothstep(0.42, 0.55, r) * (1.0 - smoothstep(0.78, 0.92, r));
  float disc = 1.0 - smoothstep(0.5, 0.62, r), glow = exp(-r * r * 3.0) * 0.5;
  float a = vk > 0.5 && vk < 1.5 ? ring + glow * 0.3 : max(disc, glow) ;
  vec3 c = vk > 1.5 ? mix(vec3(1.0), vc.rgb, smoothstep(0.0, 0.45, r)) : vc.rgb * (1.0 + (1.0 - r) * 0.4);
  o = vec4(c * a * vc.a, 1.0); }`,
  u: ['mvp', 's', 'eye', 'rw'],
};

/** Plain lines in one colour (the distance rings). */
export const FLAT = {
  vs: H + 'in vec3 a; uniform mat4 mvp; void main() { gl_Position = mvp * vec4(a, 1.0); }',
  fs: H + 'uniform vec4 c; out vec4 o; void main() { o = c; }',
  u: ['mvp', 'c'],
};
