import * as THREE from "three";
import { FullScreenQuad } from "three/addons/postprocessing/Pass.js";
import type { QualityTier } from "./quality";

/** Name tags float over the finished picture, so they stay crisp and are never blurred. */
export const LABEL_LAYER = 1;
/** Opaque alpha is 1. Two other values tell the pipeline how a surface takes part in the light. */
export const ALPHA_REFLECTIVE = 0.5;
export const ALPHA_OWN_HAZE = 0;

/** How the air of a scene looks: height fog, the glow around the sun and the shafts between trees. */
export interface Air {
  sun: THREE.Vector3;
  /** Fog away from the sun, fog towards it, and the extra light the sun scatters into it. */
  haze: THREE.Color;
  glow: THREE.Color;
  /** Metres after which the fog hides about two thirds of a surface. */
  distance: number;
  /** Metres of altitude over which the fog thins out by the same share. */
  height: number;
}

interface Effects {
  /** Taps of ambient occlusion and steps through the sun shafts, at half resolution. */
  occlusion: number;
  shafts: number;
  reflections: boolean;
  motionBlur: number;
  /** Fewer reads per pixel in the full-screen passes, for GPUs that share the system's memory. */
  lean: boolean;
}

const EFFECTS: Record<Exclude<QualityTier, "low">, Effects> = {
  high: { occlusion: 12, shafts: 14, reflections: true, motionBlur: 10, lean: false },
  medium: { occlusion: 5, shafts: 4, reflections: false, motionBlur: 0, lean: true },
};
const BLOOM_LEVELS = 6;
/** Cars whose own motion is followed, nearest first; any further away is a few pixels. */
export const MAX_ACTORS = 16;
/** Share of a 60 fps frame the shutter stays open. */
const SHUTTER = 0.22;
/** A camera that jumps further than this between two frames cut to another shot. */
const CUT_METRES = 14;
const HALTON = Array.from({ length: 8 }, (_, i) => [
  halton(i + 1, 2) - 0.5,
  halton(i + 1, 3) - 0.5,
]);

function halton(index: number, base: number): number {
  let result = 0;
  for (let f = 1 / base, i = index; i > 0; i = Math.floor(i / base), f /= base)
    result += f * (i % base);
  return result;
}

const VERTEX = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4( position.xy, 0.0, 1.0 );
}`;

/** Every pass that needs a position rebuilds it from depth with these. */
const SPACE = /* glsl */ `
uniform sampler2D tDepth;
uniform vec4 lens;      // projection scale x, y and offset x, y (jitter included)
uniform vec2 range;     // near, far
uniform mat4 cameraWorld;
uniform vec2 pixel;     // one full-resolution pixel in uv
uniform float phase;
varying vec2 vUv;
float metres( float d ) { return range.x * range.y / ( range.y - d * ( range.y - range.x ) ); }
vec3 viewAt( vec2 uv, float z ) { return vec3( ( uv * 2.0 - 1.0 + lens.zw ) * z / lens.xy, - z ); }
vec3 viewAt( vec2 uv ) { return viewAt( uv, metres( texture2D( tDepth, uv ).r ) ); }
float dither( vec2 at ) { return fract( 52.9829189 * fract( dot( at, vec2( 0.06711056, 0.00583715 ) ) ) + phase ); }
`;

/** Red: ambient occlusion. Green: how much of the ray to the surface the sun lights. */
const AIR_PASS = /* glsl */ `
#include <packing>
${SPACE}
uniform sampler2D tCircuit;
uniform mat4 circuitMatrix;
void main() {
  float d = texture2D( tDepth, vUv ).r;
  float z = metres( d );
  vec3 at = viewAt( vUv, z );
  float noise = dither( gl_FragCoord.xy );
  float occlusion = 1.0;
  if ( d < 1.0 && z < 180.0 ) {
    vec2 px = pixel * 2.0;
    vec3 l = at - viewAt( vUv - vec2( px.x, 0.0 ) ), r = viewAt( vUv + vec2( px.x, 0.0 ) ) - at;
    vec3 b = at - viewAt( vUv - vec2( 0.0, px.y ) ), t = viewAt( vUv + vec2( 0.0, px.y ) ) - at;
    vec3 normal = normalize( cross( abs( l.z ) < abs( r.z ) ? l : r, abs( b.z ) < abs( t.z ) ? b : t ) );
    float radius = mix( 0.75, 2.4, smoothstep( 8.0, 60.0, z ) );
    vec2 reach = min( radius * lens.xy * 0.5 / z, vec2( 0.16 ) );
    float bias = 0.012 + z * 0.0016;
    float sum = 0.0;
    for ( float i = 0.0; i < float( OCCLUSION ); i ++ ) {
      float a = ( i + noise ) / float( OCCLUSION );
      float turn = i * 2.39996323 + noise * 6.2831853;
      vec3 v = viewAt( vUv + vec2( cos( turn ), sin( turn ) ) * reach * a ) - at;
      float vv = dot( v, v );
      float f = max( radius * radius - vv, 0.0 ) / ( radius * radius );
      sum += f * f * max( dot( v, normal ) - bias, 0.0 ) / ( sqrt( vv ) + 0.02 );
    }
    occlusion = clamp( 1.0 - sum * 2.6 / float( OCCLUSION ), 0.0, 1.0 );
  }
  float shafts = 1.0;
  #if SHAFTS > 0
    vec3 eye = cameraWorld[ 3 ].xyz;
    vec3 ray = ( cameraWorld * vec4( at, 1.0 ) ).xyz - eye;
    float far = length( ray );
    vec3 stride = ray / far * min( far, 190.0 ) / float( SHAFTS );
    float lit = 0.0, total = 0.0;
    for ( float i = 0.0; i < float( SHAFTS ); i ++ ) {
      vec3 p = eye + stride * ( i + noise );
      vec3 s = ( circuitMatrix * vec4( p, 1.0 ) ).xyz;
      float w = exp( - max( p.y, 0.0 ) * 0.03 );
      total += w;
      bool outside = any( greaterThan( abs( s - 0.5 ), vec3( 0.5 ) ) );
      lit += w * ( outside ? 1.0 : step( s.z, unpackRGBAToDepth( texture2D( tCircuit, s.xy ) ) ) );
    }
    shafts = lit / total;
  #endif
  gl_FragColor = vec4( occlusion, shafts, 0.0, 1.0 );
}`;

const COMPOSITE_PASS = /* glsl */ `
${SPACE}
uniform sampler2D tColor, tAir;
uniform mat4 worldView;
uniform vec3 sun, haze, glow;
uniform vec2 fog;       // distance, height
uniform vec2 airPixel;
/** The half-resolution pass, taken only from neighbours at the same depth. */
vec2 airAt( float z ) {
  vec2 sum = vec2( 0.0 );
  float total = 0.0;
  #ifdef LEAN
    const int FROM = 0;
    vec2 centre = ( floor( vUv / airPixel - 0.5 ) + 0.5 ) * airPixel;
  #else
    const int FROM = -1;
    vec2 centre = vUv;
  #endif
  for ( int x = FROM; x <= 1; x ++ )
    for ( int y = FROM; y <= 1; y ++ ) {
      vec2 uv = centre + vec2( x, y ) * airPixel;
      float w = 0.0005 + max( 0.0, 1.0 - abs( metres( texture2D( tDepth, uv ).r ) - z ) / ( 0.04 * z + 0.05 ) );
      sum += texture2D( tAir, uv ).rg * w;
      total += w;
    }
  return sum / total;
}
#ifdef REFLECTIONS
/** Screen-space reflection off the level road: what stands on it, seen at a grazing angle. */
vec4 mirror( vec3 at, vec3 toEye, vec3 up ) {
  float noise = dither( gl_FragCoord.xy );
  // Asphalt is rough: the noise spreads the ray, and temporal anti-aliasing turns it into blur.
  float scatter = dither( gl_FragCoord.yx + 37.0 ) - 0.5;
  vec3 ray = normalize( reflect( - toEye, up ) + up * scatter * SCATTER );
  float travel = 0.35 + noise * 0.35, last = 0.0;
  for ( int i = 0; i < STEPS; i ++ ) {
    vec3 p = at + ray * travel;
    if ( p.z > - range.x ) break;
    vec2 uv = ( p.xy * lens.xy / - p.z - lens.zw ) * 0.5 + 0.5;
    if ( any( greaterThan( abs( uv - 0.5 ), vec2( 0.5 ) ) ) ) break;
    float gap = - p.z - metres( texture2D( tDepth, uv ).r );
    if ( gap > 0.0 && gap < 0.6 + travel * 0.35 ) {
      float a = last, b = travel;
      for ( int k = 0; k < 4; k ++ ) {
        float m = ( a + b ) * 0.5;
        p = at + ray * m;
        uv = ( p.xy * lens.xy / - p.z - lens.zw ) * 0.5 + 0.5;
        if ( - p.z > metres( texture2D( tDepth, uv ).r ) ) b = m; else a = m;
      }
      vec2 rim = 1.0 - smoothstep( vec2( 0.4 ), vec2( 0.5 ), abs( uv - 0.5 ) );
      return vec4( min( texture2D( tColor, uv ).rgb, vec3( 6.0 ) ), rim.x * rim.y / ( 1.0 + travel * 0.06 ) );
    }
    last = travel;
    travel *= STRIDE;
  }
  return vec4( 0.0 );
}
#endif
void main() {
  float d = texture2D( tDepth, vUv ).r;
  vec4 source = texture2D( tColor, vUv );
  vec3 color = source.rgb;
  float z = metres( d );
  vec3 at = viewAt( vUv, z );
  vec3 ray = mat3( cameraWorld ) * at;
  float far = length( ray );
  vec3 direction = ray / far;
  vec2 air = airAt( z );
  // Occlusion dims the light of the sky, not the sun, so surfaces the sun blazes on keep it.
  float ao = mix( air.r, 1.0, smoothstep( 0.6, 2.5, dot( color, vec3( 0.333 ) ) ) * 0.7 );
  // Light bouncing between bright surfaces fills their creases: darken in their own hue.
  vec3 albedo = clamp( color / ( max( color.r, max( color.g, color.b ) ) + 0.08 ), 0.0, 1.0 ) * 0.5;
  color *= mix( vec3( ao ), vec3( 1.0 ), albedo * ( 1.0 - ao ) );
  #ifdef REFLECTIONS
    // Contact shade blended over the road raises its alpha, and hides the reflection with it.
    float open = ( 1.0 - source.a ) / ${(1 - ALPHA_REFLECTIVE).toFixed(1)};
    if ( d < 1.0 && open > 0.02 && open < 1.2 ) {
      vec3 up = mat3( worldView ) * vec3( 0.0, 1.0, 0.0 );
      vec3 toEye = - normalize( at );
      float fresnel = 0.05 + 0.95 * pow( 1.0 - clamp( dot( toEye, up ), 0.0, 1.0 ), 5.0 );
      vec4 hit = mirror( at, toEye, up );
      color = mix( color, hit.rgb, hit.a * min( open, 1.0 ) * min( fresnel * GLOSS, 0.85 ) );
    }
  #endif
  #ifdef FOG
    float towards = max( dot( direction, sun ), 0.0 );
    float scatter = 0.2 * pow( towards, 5.0 ) + 0.9 * pow( towards, 26.0 );
    if ( d < 1.0 && source.a > 0.2 ) {
      // Exponential fog that thins with altitude, integrated along the ray.
      float rise = direction.y * far / fog.y;
      float column = exp( - max( cameraWorld[ 3 ].y, 0.0 ) / fog.y ) * ( abs( rise ) < 0.001 ? 1.0 : ( 1.0 - exp( - rise ) ) / rise );
      float amount = 1.0 - exp( - pow( far / fog.x, 1.35 ) * column );
      vec3 mist = haze * mix( 0.72, 1.0, air.g ) + glow * scatter * air.g;
      color = mix( color, mist, amount );
    }
    // Sunlight hanging in the air between the trees.
    float beam = 1.0 - exp( - min( far, 190.0 ) / ( fog.x * 1.5 ) );
    color += glow * beam * ( 0.02 + scatter * ( d < 1.0 ? 0.55 : 0.2 ) ) * air.g * exp( - max( direction.y, 0.0 ) * 5.0 );
  #endif
  gl_FragColor = vec4( max( color, 0.0 ), 1.0 );
}`;

/** Screen motion since the last frame: the camera's from depth, a car's from its own rigid motion. */
const MOTION = /* glsl */ `
uniform mat4 lastView;
uniform vec2 jitter;
uniform int actors;
uniform mat4 actorInverse[ ${MAX_ACTORS} ];
uniform mat4 actorLast[ ${MAX_ACTORS} ];
vec2 motionAt( vec2 uv, float depth ) {
  vec4 world = cameraWorld * vec4( viewAt( uv, metres( depth ) ), 1.0 );
  vec4 last = lastView * world;
  for ( int i = 0; i < ${MAX_ACTORS}; i ++ ) {
    if ( i >= actors ) break;
    vec4 p = actorInverse[ i ] * world;
    if ( abs( p.x ) < 1.3 && p.y > 0.05 && p.y < 2.2 && abs( p.z ) < 2.35 ) {
      last = actorLast[ i ] * p;
      break;
    }
  }
  return uv - jitter - ( last.xy / last.w * 0.5 + 0.5 );
}
`;

const VELOCITY_PASS = /* glsl */ `
${SPACE}
${MOTION}
void main() {
  gl_FragColor = vec4( motionAt( vUv, texture2D( tDepth, vUv ).r ), 0.0, 1.0 );
}`;

const TEMPORAL_PASS = /* glsl */ `
${SPACE}
${MOTION}
uniform sampler2D tColor, tHistory, tVelocity;
uniform float keep, slack;
#ifdef LEAN
  const float NEIGHBOURS = 5.0;
#else
  const float NEIGHBOURS = 9.0;
#endif
// Compress highlights while averaging, so one bright sample cannot flicker.
vec3 pack( vec3 c ) { c /= 1.0 + max( c.r, max( c.g, c.b ) ); return vec3( dot( c, vec3( 0.25, 0.5, 0.25 ) ), dot( c, vec3( 0.5, 0.0, -0.5 ) ), dot( c, vec3( -0.25, 0.5, -0.25 ) ) ); }
vec3 unpack( vec3 c ) { float t = c.x - c.z; c = vec3( t + c.y, c.x + c.z, t - c.y ); return max( c, 0.0 ) / max( 1.0 - max( c.r, max( c.g, c.b ) ), 0.004 ); }
/** Catmull-Rom in five taps keeps the history sharp while the picture moves. */
vec3 history( vec2 uv ) {
  vec2 at = uv / pixel, c = floor( at - 0.5 ) + 0.5, f = at - c;
  vec2 w0 = f * ( -0.5 + f * ( 1.0 - 0.5 * f ) ), w1 = 1.0 + f * f * ( -2.5 + 1.5 * f );
  vec2 w2 = f * ( 0.5 + f * ( 2.0 - 1.5 * f ) ), w3 = f * f * ( -0.5 + 0.5 * f );
  vec2 w12 = w1 + w2, u0 = ( c - 1.0 ) * pixel, u3 = ( c + 2.0 ) * pixel, u12 = ( c + w2 / w12 ) * pixel;
  vec4 s = vec4( texture2D( tHistory, u12 ).rgb, 1.0 ) * w12.x * w12.y;
  s += vec4( texture2D( tHistory, vec2( u12.x, u0.y ) ).rgb, 1.0 ) * w12.x * w0.y;
  s += vec4( texture2D( tHistory, vec2( u0.x, u12.y ) ).rgb, 1.0 ) * w0.x * w12.y;
  s += vec4( texture2D( tHistory, vec2( u3.x, u12.y ) ).rgb, 1.0 ) * w3.x * w12.y;
  s += vec4( texture2D( tHistory, vec2( u12.x, u3.y ) ).rgb, 1.0 ) * w12.x * w3.y;
  return max( s.rgb / s.w, 0.0 );
}
void main() {
  vec3 now = vec3( 0.0 ), mean = vec3( 0.0 ), square = vec3( 0.0 );
  vec2 nearest = vUv;
  float closest = 1.0;
  for ( int x = -1; x <= 1; x ++ )
    for ( int y = -1; y <= 1; y ++ ) {
      #ifdef LEAN
        if ( x != 0 && y != 0 ) continue;
      #endif
      vec2 uv = vUv + vec2( x, y ) * pixel;
      vec3 c = pack( texture2D( tColor, uv ).rgb );
      if ( x == 0 && y == 0 ) now = c;
      mean += c;
      square += c * c;
      float d = texture2D( tDepth, uv ).r;
      if ( d < closest ) { closest = d; nearest = uv; }
    }
  mean /= NEIGHBOURS;
  vec3 spread = sqrt( max( square / NEIGHBOURS - mean * mean, 0.0 ) ) * slack;
  // Outlines move with whatever is in front.
  #ifdef LEAN
    vec2 velocity = motionAt( nearest, closest );
  #else
    vec2 velocity = texture2D( tVelocity, nearest ).rg;
  #endif
  vec2 uv = vUv - velocity;
  vec3 old = pack( history( uv ) );
  vec3 offset = ( old - mean ) / max( spread, 0.0001 );
  float outside = max( abs( offset.x ), max( abs( offset.y ), abs( offset.z ) ) );
  if ( outside > 1.0 ) old = mean + ( old - mean ) / outside;
  bool lost = any( greaterThan( abs( uv - 0.5 ), vec2( 0.5 ) ) );
  gl_FragColor = vec4( unpack( mix( now, old, lost ? 0.0 : keep ) ), 1.0 );
}`;

const MOTION_PASS = /* glsl */ `
uniform sampler2D tColor, tVelocity, tDepth;
uniform vec2 pixel;
uniform float shutter, phase;
varying vec2 vUv;
void main() {
  vec3 color = texture2D( tColor, vUv ).rgb;
  vec2 velocity = texture2D( tVelocity, vUv ).rg * shutter;
  float reach = length( velocity / pixel );
  if ( reach > 0.7 ) {
    velocity *= min( 1.0, 34.0 / reach );
    float noise = fract( 52.9829189 * fract( dot( gl_FragCoord.xy, vec2( 0.06711056, 0.00583715 ) ) ) + phase ) - 0.5;
    float total = 1.0;
    float self = length( velocity );
    for ( int i = 0; i < SAMPLES; i ++ ) {
      float t = ( float( i ) + 0.5 + noise ) / float( SAMPLES ) - 0.5;
      vec2 uv = clamp( vUv + velocity * t, pixel, 1.0 - pixel );
      // Something that hardly moves across the screen (the driver's own car) must not smear into this.
      float other = length( texture2D( tVelocity, uv ).rg * shutter );
      float w = smoothstep( 0.25, 0.75, other / self );
      color += texture2D( tColor, uv ).rgb * w;
      total += w;
    }
    color /= total;
  }
  gl_FragColor = vec4( color, 1.0 );
}`;

/** Thirteen taps in five overlapping boxes: no shimmer as a highlight crosses pixels. */
const BLOOM_DOWN = /* glsl */ `
uniform sampler2D tColor;
uniform vec2 pixel;
varying vec2 vUv;
vec3 at( float x, float y ) {
  vec3 c = texture2D( tColor, vUv + vec2( x, y ) * pixel ).rgb;
  #ifdef FIRST
    c = min( c, vec3( 24.0 ) );
  #endif
  return c;
}
void main() {
  vec3 color = at( 0.0, 0.0 ) * 0.125;
  color += ( at( -1.0, -1.0 ) + at( 1.0, -1.0 ) + at( -1.0, 1.0 ) + at( 1.0, 1.0 ) ) * 0.125;
  color += ( at( -2.0, 0.0 ) + at( 2.0, 0.0 ) + at( 0.0, -2.0 ) + at( 0.0, 2.0 ) ) * 0.0625;
  color += ( at( -2.0, -2.0 ) + at( 2.0, -2.0 ) + at( -2.0, 2.0 ) + at( 2.0, 2.0 ) ) * 0.03125;
  gl_FragColor = vec4( color, 1.0 );
}`;
const BLOOM_UP = /* glsl */ `
uniform sampler2D tColor;
uniform vec2 pixel;
varying vec2 vUv;
vec3 at( float x, float y ) { return texture2D( tColor, vUv + vec2( x, y ) * pixel ).rgb; }
void main() {
  vec3 color = at( 0.0, 0.0 ) * 4.0 + ( at( -1.0, 0.0 ) + at( 1.0, 0.0 ) + at( 0.0, -1.0 ) + at( 0.0, 1.0 ) ) * 2.0
    + at( -1.0, -1.0 ) + at( 1.0, -1.0 ) + at( -1.0, 1.0 ) + at( 1.0, 1.0 );
  gl_FragColor = vec4( color / 16.0, 0.62 );
}`;

const FINAL_PASS = /* glsl */ `
uniform sampler2D tColor, tBloom;
uniform vec2 pixel;
uniform float bloom, sharpen;
varying vec2 vUv;
void main() {
  vec3 color = texture2D( tColor, vUv ).rgb;
  vec3 n = texture2D( tColor, vUv + vec2( 0.0, pixel.y ) ).rgb, s = texture2D( tColor, vUv - vec2( 0.0, pixel.y ) ).rgb;
  vec3 e = texture2D( tColor, vUv + vec2( pixel.x, 0.0 ) ).rgb, w = texture2D( tColor, vUv - vec2( pixel.x, 0.0 ) ).rgb;
  // Give back the detail averaging took, without ringing past the neighbours.
  vec3 low = min( color, min( min( n, s ), min( e, w ) ) ), high = max( color, max( max( n, s ), max( e, w ) ) );
  color = clamp( color + ( color * 4.0 - n - s - e - w ) * sharpen, low, high );
  color = mix( color, texture2D( tBloom, vUv ).rgb, bloom );
  gl_FragColor = vec4( color, 1.0 );
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  // Half a step of noise hides the bands an 8-bit sky would show.
  gl_FragColor.rgb += ( fract( 52.9829189 * fract( dot( gl_FragCoord.xy, vec2( 0.06711056, 0.00583715 ) ) ) ) - 0.5 ) / 255.0;
}`;

type Uniforms = Record<string, THREE.IUniform>;

/** The visible actors nearest to the camera, as many as the shaders can follow. */
export function followedActors(
  actors: readonly THREE.Object3D[],
  eye: THREE.Vector3,
): THREE.Object3D[] {
  const visible = actors.filter((actor) => actor.visible);
  if (visible.length <= MAX_ACTORS) return visible;
  const away = (actor: THREE.Object3D) => actor.position.distanceToSquared(eye);
  return visible.sort((a, b) => away(a) - away(b)).slice(0, MAX_ACTORS);
}

/** Whether this context can draw into and average floating-point colour. */
function canDrawHdr(renderer: THREE.WebGLRenderer): boolean {
  return renderer.extensions.has("EXT_color_buffer_float");
}

function pass(fragmentShader: string, uniforms: Uniforms, defines: Record<string, unknown> = {}) {
  return new FullScreenQuad(
    new THREE.ShaderMaterial({
      vertexShader: VERTEX,
      fragmentShader,
      uniforms,
      defines,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    }),
  );
}

function blurUniforms(): Uniforms {
  return { tColor: { value: null }, pixel: { value: new THREE.Vector2() } };
}

function target(type: THREE.TextureDataType, format: THREE.PixelFormat = THREE.RGBAFormat) {
  return new THREE.WebGLRenderTarget(1, 1, { type, format, depthBuffer: false });
}

/**
 * Draws a scene the way a camera would see it: linear HDR colour, then ambient occlusion, fog
 * and sun shafts, reflections, temporal anti-aliasing, motion blur, bloom and the film curve.
 * It only needs the depth buffer, so any scene of ordinary three materials can use it.
 */
export class Pipeline {
  private readonly scene3d: THREE.WebGLRenderTarget;
  private readonly air = target(THREE.UnsignedByteType);
  private readonly lit: THREE.WebGLRenderTarget;
  private readonly velocity = target(THREE.HalfFloatType, THREE.RGFormat);
  private history = [target(THREE.HalfFloatType), target(THREE.HalfFloatType)];
  private readonly moved: THREE.WebGLRenderTarget | null;
  private readonly glare: THREE.WebGLRenderTarget[];
  private readonly glareShift: number;
  private readonly space: Uniforms;
  private readonly airPass: FullScreenQuad;
  private readonly composite: FullScreenQuad;
  private readonly velocityPass: FullScreenQuad | null;
  private readonly motionSpace: Uniforms;
  private readonly temporal: FullScreenQuad;
  private readonly motion: FullScreenQuad | null;
  private readonly down: FullScreenQuad[];
  private readonly up: FullScreenQuad;
  private readonly final: FullScreenQuad;
  private readonly calm = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)");
  private readonly size = new THREE.Vector2();
  private readonly lastView = new THREE.Matrix4();
  private readonly lastEye = new THREE.Vector3();
  private readonly view = new THREE.Matrix4();
  private readonly eye = new THREE.Vector3();
  private readonly lastPose = new WeakMap<THREE.Object3D, THREE.Matrix4>();
  private readonly actorInverse = Array.from({ length: MAX_ACTORS }, () => new THREE.Matrix4());
  private readonly actorLast = Array.from({ length: MAX_ACTORS }, () => new THREE.Matrix4());
  private frame = 0;
  /** Frames since the camera last moved: a still picture may average ever longer. */
  private still = 0;
  private lastTime = 0;
  /** Nothing to average with yet: the first frame, or the first after a cut or a resize. */
  private fresh = true;

  /** The light whose shadow map covers the whole world; its trees cut the sun into shafts. */
  private circuit: THREE.DirectionalLight | null = null;

  /** A pipeline for this renderer, or null where it must draw straight to the canvas. */
  static create(
    renderer: THREE.WebGLRenderer,
    tier: Exclude<QualityTier, "low">,
    outdoors = true,
  ): Pipeline | null {
    return canDrawHdr(renderer) ? new Pipeline(renderer, tier, outdoors) : null;
  }

  private constructor(
    private readonly renderer: THREE.WebGLRenderer,
    tier: Exclude<QualityTier, "low">,
    outdoors: boolean,
  ) {
    const effects = EFFECTS[tier];
    const lean: Record<string, unknown> = effects.lean ? { LEAN: 1 } : {};
    // Half the size of half floats, and enough for what is drawn once and not fed back.
    const passing = () =>
      effects.lean
        ? target(THREE.UnsignedInt101111Type, THREE.RGBFormat)
        : target(THREE.HalfFloatType);
    this.lit = passing();
    // The glow is wide and faint: starting it at a quarter of the size shows no difference.
    this.glareShift = effects.lean ? 1 : 0;
    this.glare = Array.from({ length: BLOOM_LEVELS - this.glareShift }, passing);
    this.scene3d = new THREE.WebGLRenderTarget(1, 1, {
      type: THREE.HalfFloatType,
      depthTexture: new THREE.DepthTexture(1, 1, THREE.UnsignedIntType),
    });
    const depth = { value: this.scene3d.depthTexture };
    const pixel = { value: new THREE.Vector2() };
    this.space = {
      tDepth: depth,
      lens: { value: new THREE.Vector4() },
      range: { value: new THREE.Vector2() },
      cameraWorld: { value: new THREE.Matrix4() },
      pixel,
      phase: { value: 0 },
    };
    this.airPass = pass(
      AIR_PASS,
      { ...this.space, tCircuit: { value: null }, circuitMatrix: { value: new THREE.Matrix4() } },
      { OCCLUSION: effects.occlusion, SHAFTS: outdoors ? effects.shafts : 0 },
    );
    this.composite = pass(
      COMPOSITE_PASS,
      {
        ...this.space,
        tColor: { value: this.scene3d.texture },
        tAir: { value: this.air.texture },
        worldView: { value: new THREE.Matrix4() },
        airPixel: { value: new THREE.Vector2() },
        sun: { value: null },
        haze: { value: null },
        glow: { value: null },
        fog: { value: new THREE.Vector2() },
      },
      {
        // Asphalt only catches a sheen at grazing angles; the garage's sealed floor is polished.
        GLOSS: outdoors ? "0.62" : "2.2",
        SCATTER: outdoors ? "0.13" : "0.03",
        STEPS: outdoors ? 14 : 30,
        STRIDE: outdoors ? "1.42" : "1.17",
        ...(effects.reflections || !outdoors ? { REFLECTIONS: 1 } : {}),
        ...(outdoors ? { FOG: 1 } : {}),
        ...lean,
      },
    );
    this.motionSpace = {
      ...this.space,
      lastView: { value: this.lastView },
      jitter: { value: new THREE.Vector2() },
      actors: { value: 0 },
      actorInverse: { value: this.actorInverse },
      actorLast: { value: this.actorLast },
    };
    // Motion blur reads the motion again; without it the temporal pass works it out itself.
    this.velocityPass = effects.lean ? null : pass(VELOCITY_PASS, this.motionSpace);
    this.temporal = pass(
      TEMPORAL_PASS,
      {
        ...this.motionSpace,
        tColor: { value: this.lit.texture },
        tHistory: { value: null },
        tVelocity: { value: this.velocity.texture },
        keep: { value: 0 },
        slack: { value: 1 },
      },
      lean,
    );
    // Speed is for the road; the garage's slow dolly must keep the car on show sharp.
    this.moved = outdoors && effects.motionBlur > 0 ? target(THREE.HalfFloatType) : null;
    this.motion = this.moved
      ? pass(
          MOTION_PASS,
          {
            tColor: { value: null },
            tVelocity: { value: this.velocity.texture },
            tDepth: depth,
            pixel,
            phase: this.space.phase,
            shutter: { value: 0 },
          },
          { SAMPLES: effects.motionBlur },
        )
      : null;
    this.down = [pass(BLOOM_DOWN, blurUniforms(), { FIRST: 1 }), pass(BLOOM_DOWN, blurUniforms())];
    this.up = pass(BLOOM_UP, blurUniforms());
    const upward = this.up.material as THREE.ShaderMaterial;
    upward.blending = THREE.NormalBlending;
    upward.transparent = true;
    this.final = pass(FINAL_PASS, {
      tColor: { value: null },
      tBloom: { value: this.glare[0].texture },
      pixel,
      bloom: { value: 0.038 },
      sharpen: { value: 0.18 },
    });
    this.final.material.toneMapped = true;
  }

  /** Draw another world with the same programs and buffers. */
  enter(air: Air, circuit: THREE.DirectionalLight): void {
    this.circuit = circuit;
    const { uniforms } = this.composite.material as THREE.ShaderMaterial;
    uniforms.sun.value = air.sun;
    uniforms.haze.value = air.haze;
    uniforms.glow.value = air.glow;
    (uniforms.fog.value as THREE.Vector2).set(air.distance, air.height);
    this.fresh = true;
  }

  /** Link shaders for the target each part is really drawn into; three keys programs on it. */
  compile(object: THREE.Object3D, camera: THREE.Camera, scene?: THREE.Scene): void {
    const { renderer } = this;
    renderer.setRenderTarget(this.scene3d);
    renderer.compile(object, camera, scene ?? null);
    renderer.setRenderTarget(null);
    object.traverse((part) => {
      if (part instanceof THREE.Sprite) renderer.compile(part, camera, scene ?? null);
    });
  }

  /** `actors` move on their own: their pixels follow them, not the ground they pass. */
  render(
    scene: THREE.Scene,
    camera: THREE.PerspectiveCamera,
    actors: readonly THREE.Object3D[] = [],
  ): void {
    const { renderer } = this;
    this.resize();
    const { x: width, y: height } = this.size;
    const now = performance.now();
    const frameMs = Math.min(100, Math.max(1, now - this.lastTime));
    this.lastTime = now;
    this.frame++;
    if (camera.parent === null) camera.updateMatrixWorld();
    scene.updateMatrixWorld();
    this.view.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.eye.setFromMatrixPosition(camera.matrixWorld);
    if (this.fresh || this.eye.distanceTo(this.lastEye) > CUT_METRES) {
      this.fresh = true;
      this.lastView.copy(this.view);
    }
    this.still = this.view.equals(this.lastView) ? this.still + 1 : 0;
    this.trackActors(actors);

    // Shift the picture by a fraction of a pixel, differently each frame, and average.
    const [jx, jy] = HALTON[this.frame % HALTON.length];
    const { elements } = camera.projectionMatrix;
    const [ox, oy] = [elements[8], elements[9]];
    elements[8] += (2 * jx) / width;
    elements[9] += (2 * jy) / height;
    const { lens, range, cameraWorld, phase } = this.space;
    (lens.value as THREE.Vector4).set(elements[0], elements[5], elements[8], elements[9]);
    (range.value as THREE.Vector2).set(camera.near, camera.far);
    (cameraWorld.value as THREE.Matrix4).copy(camera.matrixWorld);
    phase.value = (this.frame * 0.61803399) % 1;

    // Already up to date, and drawn twice: once here and once for its name tags.
    const { matrixWorldAutoUpdate } = scene;
    scene.matrixWorldAutoUpdate = false;
    renderer.setRenderTarget(this.scene3d);
    renderer.render(scene, camera);
    elements[8] = ox;
    elements[9] = oy;

    const { circuit } = this;
    const airUniforms = (this.airPass.material as THREE.ShaderMaterial).uniforms;
    if (circuit) {
      airUniforms.tCircuit.value = circuit.shadow.map?.texture ?? null;
      airUniforms.circuitMatrix.value = circuit.shadow.matrix;
    }
    this.draw(this.airPass, this.air);
    const composite = (this.composite.material as THREE.ShaderMaterial).uniforms;
    (composite.worldView.value as THREE.Matrix4).copy(camera.matrixWorldInverse);
    this.draw(this.composite, this.lit);
    // Raising the projection's offset moves the picture the other way.
    (this.motionSpace.jitter.value as THREE.Vector2).set(-jx / width, -jy / height);
    if (this.velocityPass) this.draw(this.velocityPass, this.velocity);

    const [output, previous] = this.history;
    const temporal = (this.temporal.material as THREE.ShaderMaterial).uniforms;
    temporal.tHistory.value = previous.texture;
    temporal.keep.value = this.fresh ? 0 : Math.max(0.9, 1 - 1 / (this.still + 1));
    temporal.slack.value = this.still > 1 ? 3 : 1.15;
    this.draw(this.temporal, output);
    this.history = [previous, output];
    let picture = output;
    if (this.motion && this.moved && !this.fresh && !this.calm?.matches) {
      const motion = (this.motion.material as THREE.ShaderMaterial).uniforms;
      motion.tColor.value = output.texture;
      motion.shutter.value = (SHUTTER * (1000 / 60)) / frameMs;
      this.draw(this.motion, this.moved);
      picture = this.moved;
    }
    this.bloom(picture);
    (this.final.material as THREE.ShaderMaterial).uniforms.tColor.value = picture.texture;
    this.draw(this.final, null);
    this.drawLabels(scene, camera);
    scene.matrixWorldAutoUpdate = matrixWorldAutoUpdate;

    this.lastView.copy(this.view);
    this.lastEye.copy(this.eye);
    this.fresh = false;
  }

  /** Whether a still picture has gathered enough frames to stop drawing. */
  static readonly SETTLED = 24;

  private trackActors(actors: readonly THREE.Object3D[]): void {
    const followed = followedActors(actors, this.eye);
    followed.forEach((actor, i) => {
      this.actorInverse[i].copy(actor.matrixWorld).invert();
      this.actorLast[i].multiplyMatrices(
        this.lastView,
        this.lastPose.get(actor) ?? actor.matrixWorld,
      );
    });
    for (const actor of actors) {
      const last = this.lastPose.get(actor);
      if (last) last.copy(actor.matrixWorld);
      else this.lastPose.set(actor, actor.matrixWorld.clone());
    }
    this.motionSpace.actors.value = followed.length;
  }

  private bloom(picture: THREE.WebGLRenderTarget): void {
    let source = picture;
    this.glare.forEach((level, index) => {
      const quad = this.down[index === 0 ? 0 : 1];
      this.blur(quad, source, level);
      source = level;
    });
    const { renderer } = this;
    renderer.autoClear = false;
    for (let i = this.glare.length - 1; i > 0; i--)
      this.blur(this.up, this.glare[i], this.glare[i - 1]);
    renderer.autoClear = true;
  }

  private blur(
    quad: FullScreenQuad,
    source: THREE.WebGLRenderTarget,
    into: THREE.WebGLRenderTarget,
  ): void {
    const { uniforms } = quad.material as THREE.ShaderMaterial;
    uniforms.tColor.value = source.texture;
    (uniforms.pixel.value as THREE.Vector2).set(1 / source.width, 1 / source.height);
    this.draw(quad, into);
  }

  private draw(quad: FullScreenQuad, into: THREE.WebGLRenderTarget | null): void {
    this.renderer.setRenderTarget(into);
    quad.render(this.renderer);
  }

  private drawLabels(scene: THREE.Scene, camera: THREE.PerspectiveCamera): void {
    const { renderer } = this;
    const { background } = scene;
    const layers = camera.layers.mask;
    scene.background = null;
    camera.layers.set(LABEL_LAYER);
    renderer.autoClear = false;
    renderer.render(scene, camera);
    renderer.autoClear = true;
    camera.layers.mask = layers;
    scene.background = background;
  }

  private resize(): void {
    const { x, y } = this.size;
    this.renderer.getDrawingBufferSize(this.size);
    const { x: width, y: height } = this.size;
    if (x === width && y === height) return;
    this.fresh = true;
    for (const full of [this.scene3d, this.lit, this.velocity, ...this.history, this.moved])
      full?.setSize(width, height);
    const half = [Math.max(1, Math.ceil(width / 2)), Math.max(1, Math.ceil(height / 2))] as const;
    this.air.setSize(...half);
    this.glare.forEach((level, i) =>
      level.setSize(
        Math.max(1, half[0] >> (i + this.glareShift)),
        Math.max(1, half[1] >> (i + this.glareShift)),
      ),
    );
    (this.space.pixel.value as THREE.Vector2).set(1 / width, 1 / height);
    const { airPixel } = (this.composite.material as THREE.ShaderMaterial).uniforms;
    (airPixel.value as THREE.Vector2).set(1 / half[0], 1 / half[1]);
  }

  /** Free the full-screen targets until the next frame sizes them again. */
  release(): void {
    for (const buffer of this.targets()) buffer.dispose();
    this.size.set(0, 0);
  }

  dispose(): void {
    this.release();
    this.scene3d.depthTexture?.dispose();
    for (const quad of [
      this.airPass,
      this.composite,
      this.velocityPass,
      this.temporal,
      this.motion,
      ...this.down,
      this.up,
      this.final,
    ])
      quad?.material.dispose();
  }

  private targets(): THREE.WebGLRenderTarget[] {
    const all = [this.scene3d, this.air, this.lit, this.velocity, ...this.history, ...this.glare];
    return this.moved ? [...all, this.moved] : all;
  }
}
