import * as THREE from "three";

export const WIDTH = 1920;
export const HEIGHT = 1080;

/** The film's look, per shot. Defaults keep the game's own tone mapping and exposure. */
export interface Grade {
  exposure: number;
  bloom: number;
  /** Light shafts from the sun, where it is in frame. */
  rays: number;
  contrast: number;
  saturation: number;
  /** Colour pushed into the shadows and the highlights. */
  shadows: [number, number, number];
  highlights: [number, number, number];
  vignette: number;
  /** 1 shows the shot, 0 is black, above 1 blows out to white. */
  fade: number;
}
export const GRADE: Grade = {
  exposure: 1.2,
  bloom: 0.09,
  rays: 0.35,
  contrast: 1.08,
  saturation: 1.08,
  shadows: [-0.012, 0.0, 0.018],
  highlights: [0.018, 0.004, -0.014],
  vignette: 0.32,
  fade: 1,
};

const VERTEX = `varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0., 1.); }`;
const pass = (fragment: string, uniforms: Record<string, unknown>, additive = false) =>
  new THREE.ShaderMaterial({
    vertexShader: VERTEX,
    fragmentShader: `varying vec2 vUv;\n${fragment}`,
    uniforms: Object.fromEntries(Object.entries(uniforms).map(([k, value]) => [k, { value }])),
    depthTest: false,
    depthWrite: false,
    transparent: additive,
    ...(additive
      ? {
          blending: THREE.CustomBlending,
          blendSrc: THREE.OneFactor,
          blendDst: THREE.OneFactor,
          blendEquation: THREE.AddEquation,
        }
      : {}),
  });

const LEVELS = 6;

/** Accumulates sub-frames in linear HDR, then blooms, grades and encodes one 8-bit frame. */
export class Post {
  private readonly quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2));
  private readonly flat = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly scene: THREE.WebGLRenderTarget;
  private readonly sum: THREE.WebGLRenderTarget;
  private readonly down: THREE.WebGLRenderTarget[] = [];
  private readonly up: THREE.WebGLRenderTarget[] = [];
  private readonly shafts: THREE.WebGLRenderTarget[];
  private readonly out: THREE.WebGLRenderTarget;
  private readonly pixels = new Uint8Array(WIDTH * HEIGHT * 4);
  private readonly add = pass(
    `uniform sampler2D map; uniform float weight;
     void main() { gl_FragColor = vec4(min(texture2D(map, vUv).rgb, vec3(60.)) * weight, 1.); }`,
    { map: null, weight: 1 },
    true,
  );
  private readonly shrink = pass(
    `uniform sampler2D map; uniform vec2 texel; uniform float threshold;
     vec3 tap(float x, float y) { return texture2D(map, vUv + vec2(x, y) * texel).rgb; }
     void main() {
       vec3 c = tap(0., 0.) * .125
         + (tap(-2., 2.) + tap(2., 2.) + tap(-2., -2.) + tap(2., -2.)) * .03125
         + (tap(0., 2.) + tap(-2., 0.) + tap(2., 0.) + tap(0., -2.)) * .0625
         + (tap(-1., 1.) + tap(1., 1.) + tap(-1., -1.) + tap(1., -1.)) * .125;
       if (threshold > 0.) {
         float l = max(c.r, max(c.g, c.b));
         c *= smoothstep(threshold * .6, threshold * 1.8, l);
         c = min(c, vec3(14.));
       }
       gl_FragColor = vec4(c, 1.);
     }`,
    { map: null, texel: new THREE.Vector2(), threshold: 0 },
  );
  private readonly grow = pass(
    `uniform sampler2D map, fine; uniform vec2 texel;
     vec3 tap(float x, float y) { return texture2D(map, vUv + vec2(x, y) * texel).rgb; }
     void main() {
       vec3 c = tap(0., 0.) * .25 + (tap(1., 0.) + tap(-1., 0.) + tap(0., 1.) + tap(0., -1.)) * .125
         + (tap(1., 1.) + tap(-1., 1.) + tap(1., -1.) + tap(-1., -1.)) * .0625;
       gl_FragColor = vec4(texture2D(fine, vUv).rgb + c * .82, 1.);
     }`,
    { map: null, fine: null, texel: new THREE.Vector2() },
  );
  private readonly shaft = pass(
    `uniform sampler2D map; uniform vec2 sun; uniform float reach, mask;
     void main() {
       vec2 to = (sun - vUv) * reach / 24.;
       vec3 c = vec3(0.); float w = 1., total = 0.; vec2 p = vUv;
       for (int i = 0; i < 24; i++) {
         vec2 e = smoothstep(vec2(0.), vec2(.04), p) * smoothstep(vec2(0.), vec2(.04), 1. - p);
         // Only the sky round the sun throws shafts, not glints off a nearby car.
         float near = 1. - smoothstep(.08, .34, length((p - sun) * vec2(1.78, 1.)));
         c += texture2D(map, p).rgb * w * e.x * e.y * mix(1., near, mask); total += w; w *= .955; p += to;
       }
       gl_FragColor = vec4(c / total, 1.);
     }`,
    { map: null, sun: new THREE.Vector2(), reach: 1, mask: 1 },
  );
  private readonly finish = pass(
    `uniform sampler2D map, bloomMap, shaftMap;
     uniform float exposure, bloom, rays, contrast, saturation, vignette, fade, seed;
     uniform vec3 shadows, highlights;
     vec3 fit(vec3 v) {
       vec3 a = v * (v + .0245786) - .000090537;
       vec3 b = v * (.983729 * v + .4329510) + .238081;
       return a / b;
     }
     vec3 aces(vec3 c) {
       const mat3 In = mat3(.59719, .07600, .02840, .35458, .90834, .13383, .04823, .01566, .83777);
       const mat3 Out = mat3(1.60475, -.10208, -.00327, -.53108, 1.10813, -.07276, -.07367, -.00605, 1.07602);
       return clamp(Out * fit(In * (c / .6)), 0., 1.);
     }
     float hash(vec2 p) { vec3 q = fract(vec3(p.xyx) * .1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }
     void main() {
       vec2 uv = vec2(vUv.x, 1. - vUv.y);
       vec2 c = uv - .5;
       vec2 fringe = c * dot(c, c) * .0035;
       vec3 hdr = vec3(texture2D(map, uv + fringe).r, texture2D(map, uv).g, texture2D(map, uv - fringe).b);
       hdr += texture2D(bloomMap, uv).rgb * bloom + texture2D(shaftMap, uv).rgb * rays;
       float r = length(c * vec2(1.35, 1.));
       hdr *= 1. - vignette * smoothstep(.32, 1.02, r);
       hdr *= exposure * (fade > 1. ? 1. + (fade - 1.) * 12. : 1.);
       vec3 color = aces(hdr);
       color = mix(color * 12.92, 1.055 * pow(max(color, 1e-5), vec3(1. / 2.4)) - .055, step(.0031308, color));
       float l = dot(color, vec3(.2126, .7152, .0722));
       color = mix(vec3(l), color, saturation);
       color = (color - .46) * contrast + .46;
       color += shadows * (1. - smoothstep(0., .5, l)) + highlights * smoothstep(.45, 1., l);
       color += (hash(gl_FragCoord.xy + seed) - .5) * .014 * (1. - l * .6);
       gl_FragColor = vec4(clamp(color, 0., 1.) * min(fade, 1.), 1.);
     }`,
    {
      map: null,
      bloomMap: null,
      shaftMap: null,
      exposure: 1,
      bloom: 0,
      rays: 0,
      contrast: 1,
      saturation: 1,
      vignette: 0,
      fade: 1,
      seed: 0,
      shadows: new THREE.Vector3(),
      highlights: new THREE.Vector3(),
    },
  );

  constructor(private readonly renderer: THREE.WebGLRenderer) {
    const target = (w: number, h: number, type: THREE.TextureDataType, extra = {}) =>
      new THREE.WebGLRenderTarget(w, h, { type, depthBuffer: false, ...extra });
    this.scene = target(WIDTH, HEIGHT, THREE.HalfFloatType, { depthBuffer: true });
    this.sum = target(WIDTH, HEIGHT, THREE.FloatType, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
    });
    renderer.extensions.get("OES_texture_float_linear");
    for (let i = 1; i <= LEVELS; i++) {
      this.down.push(target(WIDTH >> i, HEIGHT >> i, THREE.HalfFloatType));
      this.up.push(target(WIDTH >> i, HEIGHT >> i, THREE.HalfFloatType));
    }
    this.shafts = [0, 1].map(() => target(WIDTH >> 2, HEIGHT >> 2, THREE.HalfFloatType));
    this.out = target(WIDTH, HEIGHT, THREE.UnsignedByteType);
  }

  private draw(material: THREE.ShaderMaterial, target: THREE.WebGLRenderTarget, clear = true) {
    this.quad.material = material;
    this.renderer.autoClear = clear;
    this.renderer.setRenderTarget(target);
    this.renderer.render(this.quad as unknown as THREE.Scene, this.flat);
    this.renderer.autoClear = true;
  }

  begin(): void {
    this.renderer.setRenderTarget(this.sum);
    this.renderer.setClearColor(0, 1);
    this.renderer.clear();
  }

  expose(scene: THREE.Scene, camera: THREE.Camera, weight: number): void {
    this.renderer.setRenderTarget(this.scene);
    this.renderer.render(scene, camera);
    this.add.uniforms.map.value = this.scene.texture;
    this.add.uniforms.weight.value = weight;
    this.draw(this.add, this.sum, false);
  }

  /** `sun` is where the sun sits on screen (0..1), or null when it is behind the camera. */
  develop(grade: Grade, sun: THREE.Vector2 | null, seed: number): Uint8Array {
    let source = this.sum;
    this.down.forEach((target, i) => {
      const u = this.shrink.uniforms;
      u.map.value = source.texture;
      u.texel.value.set(1 / source.width, 1 / source.height);
      u.threshold.value = i === 0 ? 1.05 : 0;
      this.draw(this.shrink, target);
      source = target;
    });
    let coarse = this.down[LEVELS - 1];
    for (let i = LEVELS - 2; i >= 0; i--) {
      const u = this.grow.uniforms;
      u.map.value = coarse.texture;
      u.fine.value = this.down[i].texture;
      u.texel.value.set(1 / coarse.width, 1 / coarse.height);
      this.draw(this.grow, this.up[i]);
      coarse = this.up[i];
    }
    let rays = 0;
    if (sun && grade.rays > 0) {
      const off = Math.max(Math.abs(sun.x - 0.5), Math.abs(sun.y - 0.5));
      rays = grade.rays * (1 - THREE.MathUtils.smoothstep(off, 0.5, 0.95));
      const u = this.shaft.uniforms;
      u.sun.value.copy(sun);
      u.map.value = this.down[1].texture;
      u.reach.value = 0.9;
      u.mask.value = 1;
      this.draw(this.shaft, this.shafts[0]);
      u.map.value = this.shafts[0].texture;
      u.reach.value = 0.12;
      u.mask.value = 0;
      this.draw(this.shaft, this.shafts[1]);
    }
    const u = this.finish.uniforms;
    u.map.value = this.sum.texture;
    u.bloomMap.value = this.up[0].texture;
    u.shaftMap.value = this.shafts[1].texture;
    for (const key of ["exposure", "bloom", "contrast", "saturation", "vignette", "fade"] as const)
      u[key].value = grade[key];
    u.rays.value = rays;
    u.seed.value = (seed % 97) * 13.7;
    u.shadows.value.set(...grade.shadows);
    u.highlights.value.set(...grade.highlights);
    this.draw(this.finish, this.out);
    this.renderer.readRenderTargetPixels(this.out, 0, 0, WIDTH, HEIGHT, this.pixels);
    this.renderer.setRenderTarget(null);
    return this.pixels;
  }
}
