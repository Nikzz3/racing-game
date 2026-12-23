import * as THREE from "three";
import { ALPHA_OWN_HAZE } from "./pipeline";
import type { QualityTier } from "./quality";

export interface SkyColors {
  zenith: number;
  horizon: number;
  glow: number;
  /** Linear radiance. The solar disk stays brighter than the sky after tone mapping. */
  disk: [r: number, g: number, b: number];
}

/** One seamless, mipmapped noise field shared by the cloud layers and rock strata. */
function noiseMap(): THREE.DataTexture {
  const values = new Uint8Array(256 * 256);
  let seed = 234;
  for (let i = 0; i < values.length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    values[i] = seed >>> 24;
  }
  const texture = new THREE.DataTexture(values, 256, 256, THREE.RedFormat);
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = true;
  texture.needsUpdate = true;
  return texture;
}

const grain = noiseMap();
const reflectionMaps = new Map<string, THREE.DataTexture>();

const RIDGE_SECTORS = 8;
const RIDGE_DETAIL: Record<QualityTier, { sides: number; rings: number }> = {
  high: { sides: 320, rings: 36 },
  medium: { sides: 200, rings: 24 },
  low: { sides: 128, rings: 16 },
};

function cloudsGlsl(tier: QualityTier): string {
  if (tier === "low") {
    return `
        float clouds(vec2 p) {
          mat2 turn = mat2(1.62, 1.27, -1.27, 1.62);
          return noiseAt(p) * .65 + noiseAt(turn * p) * .35;
        }`;
  }
  if (tier === "medium") {
    return `
        float clouds(vec2 p) {
          mat2 turn = mat2(1.62, 1.27, -1.27, 1.62);
          float f = noiseAt(p) * .54;
          p = turn * p;
          f += noiseAt(p) * .29;
          return f + noiseAt(turn * p) * .17;
        }`;
  }
  return `
        float clouds(vec2 p) {
          mat2 turn = mat2(1.62, 1.27, -1.27, 1.62);
          float f = noiseAt(p) * .48;
          p = turn * p;
          f += noiseAt(p) * .27;
          p = turn * p;
          f += noiseAt(p) * .15;
          return f + noiseAt(turn * p) * .10;
        }`;
}

export function createSky(
  colors: SkyColors,
  sunOffset: THREE.Vector3,
  tier: QualityTier = "high",
): THREE.Mesh<THREE.SphereGeometry, THREE.ShaderMaterial> {
  const vapourPass =
    tier === "low"
      ? ""
      : `
          float vapour = clouds(p * vec2(2.1, 6.5) + 17. + drift);
          float wisps = smoothstep(.5, .78, vapour) * .55;
          air = mix(air, horizon + glow * halo, wisps);`;
  const depthTerm = tier === "low" ? "clouds(base)" : "clouds(base) + .09 * (vapour - .5)";
  const sky = new THREE.Mesh(
    new THREE.SphereGeometry(1, 32, 16),
    new THREE.ShaderMaterial({
      defines: { SUN_RADIANCE: tier === "low" ? "2." : "4." },
      uniforms: {
        sunDirection: { value: sunOffset.clone().normalize() },
        zenith: { value: new THREE.Color(colors.zenith) },
        horizon: { value: new THREE.Color(colors.horizon) },
        glow: { value: new THREE.Color(colors.glow) },
        disk: { value: new THREE.Color(...colors.disk) },
        grain: { value: grain },
        drift: { value: 0 },
      },
      vertexShader: `
        varying vec3 skyDirection;
        void main() {
          skyDirection = position;
          // Only camera rotation affects the sky: driving cannot move the sun.
          vec4 clip = projectionMatrix * vec4(mat3(viewMatrix) * position, 1.0);
          gl_Position = clip.xyww;
        }
      `,
      fragmentShader: `
        uniform vec3 sunDirection, zenith, horizon, glow, disk;
        uniform sampler2D grain;
        uniform float drift;
        varying vec3 skyDirection;
        float noiseAt(vec2 p) { return texture2D(grain, p / 256.).r; }
        ${cloudsGlsl(tier)}
        void main() {
          vec3 d = normalize(skyDirection);
          float h = max(d.y, 0.);
          float facing = max(dot(d, sunDirection), 0.);
          float halo = pow(facing, 24.);
          vec3 air = mix(horizon, zenith, 1. - exp(-4.5 * h));
          air += glow * (pow(facing, 6.) * .25 + halo * .44);
          vec2 p = d.xz / (.05 + h);
          ${vapourPass}

          vec3 color = air;
          float horizonFade = smoothstep(.025, .14, h);
          if (horizonFade > 0.) {
            vec2 base = p * vec2(1.9, 2.3) + vec2(4. + drift, 5.);
            float depth = ${depthTerm};
            float density = smoothstep(.50, .70, depth) * horizonFade;
            if (density >= 0.001) {
              float edge = clouds(base + sunDirection.xz * .32);
              float direct = smoothstep(-.08, .18, depth - edge);
              vec3 shade = zenith * .52 + horizon * .11;
              vec3 rim = horizon * .74 + glow * (.4 + halo * 1.3);
              vec3 cloud = mix(shade, rim, direct * .75 + (1. - density) * .25);
              color = mix(air, cloud, density * .94);
            }
          }
          color += glow * (.64 * pow(facing, 85.) + 1.8 * pow(facing, 640.));
          float sun = smoothstep(.99972, .9998, facing) * step(.0, d.y);
          // Far brighter than any screen: the film curve whitens it and the lens lets it glow.
          color = mix(color, (disk + .3 * max(disk.r, disk.g)) * SUN_RADIANCE, sun);
          gl_FragColor = vec4(color, 1.);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `,
      side: THREE.BackSide,
      depthWrite: false,
    }),
  );
  sky.name = "sky";
  sky.frustumCulled = false;
  // Draw after the terrain. Early depth rejection skips the clouds below the skyline.
  sky.renderOrder = 1000;
  sky.userData.owned = true;
  sky.onBeforeRender = () => {
    sky.material.uniforms.drift.value = performance.now() * 0.000009;
  };
  return sky;
}

/** A small HDR light probe for paint and glass. Cached per look so Three prefilters it once per renderer. */
export function reflectionMap(colors: SkyColors, sunOffset: THREE.Vector3): THREE.DataTexture {
  const key = `${colors.zenith}|${colors.horizon}|${colors.glow}|${colors.disk.join(",")}|${sunOffset.x},${sunOffset.y},${sunOffset.z}`;
  const cached = reflectionMaps.get(key);
  if (cached) return cached;
  const width = 256,
    height = width / 2;
  const pixels = new Uint16Array(width * height * 4);
  const sun = sunOffset.clone().normalize();
  const glow = new THREE.Color(colors.glow);
  const disk = new THREE.Color(...colors.disk);
  const zenith = new THREE.Color(colors.zenith);
  const horizon = new THREE.Color(colors.horizon);
  const color = new THREE.Color(),
    highlight = new THREE.Color();
  const bounce = new THREE.Color(0x99a2bb);
  const direction = new THREE.Vector3();
  for (let y = 0; y < height; y++) {
    const lat = ((y + 0.5) / height - 0.5) * Math.PI;
    for (let x = 0; x < width; x++) {
      const lon = ((x + 0.5) / width - 0.5) * 2 * Math.PI;
      direction.set(Math.cos(lat) * Math.cos(lon), Math.sin(lat), Math.cos(lat) * Math.sin(lon));
      const facing = Math.max(0, direction.dot(sun));
      const ridge = 0.11 + 0.04 * Math.sin(13 * lon) + 0.03 * Math.sin(41 * lon);
      if (lat > ridge) {
        const cloud = noise(direction.x * 4, direction.z * 7);
        color
          .copy(horizon)
          .lerp(zenith, 1 - Math.exp(-3 * lat))
          .multiplyScalar(1.6);
        color.add(
          highlight
            .copy(horizon)
            .multiplyScalar(1.85 * THREE.MathUtils.smoothstep(cloud, 0.37, 0.74)),
        );
        color
          .add(highlight.copy(glow).multiplyScalar(Math.pow(facing, 10)))
          .add(highlight.copy(disk).multiplyScalar(10 * Math.pow(facing, 800)));
      } else {
        color.copy(bounce).multiplyScalar(lat > -0.05 ? 0.13 : 0.56 - Math.sin(lat) * 0.28);
      }
      const i = 4 * (y * width + x);
      pixels[i] = THREE.DataUtils.toHalfFloat(color.r);
      pixels[i + 1] = THREE.DataUtils.toHalfFloat(color.g);
      pixels[i + 2] = THREE.DataUtils.toHalfFloat(color.b);
      pixels[i + 3] = THREE.DataUtils.toHalfFloat(1);
    }
  }
  const texture = new THREE.DataTexture(
    pixels,
    width,
    height,
    THREE.RGBAFormat,
    THREE.HalfFloatType,
  );
  texture.mapping = THREE.EquirectangularReflectionMapping;
  texture.needsUpdate = true;
  reflectionMaps.set(key, texture);
  return texture;
}

function hash(a: number, b: number): number {
  let n = Math.imul(a, 32299) + Math.imul(b, 70657);
  n = Math.imul(n ^ (n >>> 16), 0x45d9f3b);
  return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
}

/** Smooth value noise. The same seed keeps the skyline stable across camera cuts and races. */
export function noise(x: number, z: number): number {
  const ix = Math.floor(x),
    iz = Math.floor(z);
  const sx = THREE.MathUtils.smoothstep(x - ix, 0, 1),
    sz = THREE.MathUtils.smoothstep(z - iz, 0, 1);
  const { lerp } = THREE.MathUtils;
  return lerp(
    lerp(hash(ix, iz), hash(ix + 1, iz), sx),
    lerp(hash(ix, iz + 1), hash(ix + 1, iz + 1), sx),
    sz,
  );
}

/** Two chains wrap the valley, with a saddle for the setting sun above the starting straight. */
export function createRidges(
  colors: SkyColors,
  sunOffset: THREE.Vector3,
  fog: THREE.Fog,
  quality: QualityTier | boolean = "high",
): THREE.Group | null {
  if (fog.far < 300) return null;
  const tier: QualityTier = typeof quality === "boolean" ? (quality ? "low" : "high") : quality;
  const { sides, rings } = RIDGE_DETAIL[tier];
  const full = new THREE.PlaneGeometry(1, 1, sides, rings);
  const positions = full.getAttribute("position");
  for (let i = 0; i < positions.count; i++) {
    const a = -(positions.getX(i) + 0.5) * 2 * Math.PI;
    const r = 450 + 1170 * (0.5 - positions.getY(i));
    const x = r * Math.cos(a),
      z = r * Math.sin(a);
    let crags = 0;
    for (let k = 1; k <= 32; k *= 2) {
      const n = noise(((x + 30) * k) / 310, ((z + 70) * k) / 310);
      crags += (0.5 - Math.abs(n - 0.5)) / k;
    }
    const foothills = 123 * Math.exp(-((r - 710) ** 2) / 32000);
    const peaks = 335 * Math.exp(-((r - 1220) ** 2) / 94000);
    const pass = THREE.MathUtils.smoothstep(Math.abs(z + 0.43 * x + 210), 35, 390);
    const altitude =
      (foothills + peaks) *
      (0.42 + 0.58 * pass) *
      (0.24 + 0.86 * crags) *
      (0.72 + noise(z / 270, x / 380) * 0.63);
    positions.setXYZ(i, x, Math.max(altitude - 22, Math.min((r - 458) * 0.11, 18)), z);
  }
  full.computeVertexNormals();
  const normals = full.getAttribute("normal");
  const stride = sides + 1;
  // Blend the wrap seam normals so sector 0 and sector 7 shade seamlessly together.
  const seam = new THREE.Vector3();
  for (let row = 0; row <= rings; row++) {
    const first = row * stride;
    const last = first + sides;
    seam
      .set(
        normals.getX(first) + normals.getX(last),
        normals.getY(first) + normals.getY(last),
        normals.getZ(first) + normals.getZ(last),
      )
      .normalize();
    normals.setXYZ(first, seam.x, seam.y, seam.z);
    normals.setXYZ(last, seam.x, seam.y, seam.z);
  }

  const material = new THREE.ShaderMaterial({
    uniforms: {
      sunDirection: { value: sunOffset.clone().normalize() },
      zenith: { value: new THREE.Color(colors.zenith) },
      horizon: { value: fog.color },
      glow: { value: new THREE.Color(colors.glow) },
      grain: { value: grain },
      visibility: { value: fog.far },
    },
    vertexShader: `
      varying vec3 vPosition, vNormal;
      void main() {
        vPosition = position;
        vNormal = normal;
        gl_Position = projectionMatrix * viewMatrix * vec4(position,1.);
      }
    `,
    fragmentShader: `
      uniform vec3 sunDirection, horizon, zenith, glow;
      uniform float visibility;
      uniform sampler2D grain;
      varying vec3 vPosition, vNormal;
      void main() {
        vec3 ray = vPosition - cameraPosition;
        vec3 n = normalize(vNormal);
        vec2 fold = vPosition.xz + vPosition.y * vec2(.45,.27);
        float fissure = texture2D(grain,fold / 3840.).r * .5
                      + texture2D(grain,fold / 1160.).r * .3
                      + texture2D(grain,fold / 345.).r * .2;
        float rock = smoothstep(52., 105., vPosition.y + (fissure-.5)*90.);
        float snow = smoothstep(172., 245., vPosition.y + 120.*(n.y-.8) + (fissure-.5)*220.);
        float light = max(0., dot(n,sunDirection) + (fissure-.6) * .58);
        vec3 albedo = mix(vec3(.035,.063,.051),vec3(.21,.18,.16),rock);
        albedo = mix(albedo,vec3(.95,.95,1.),snow);
        vec3 color = albedo * (.15 + zenith * .45 + glow * light * 1.8) * (.48+fissure);
        float towardSun = max(0., dot(normalize(ray),sunDirection));
        float scatter = pow(towardSun, 12.);
        float haze = 1. - exp(-length(ray) / visibility * (.72 * exp(-vPosition.y * .012) + .2));
        vec3 mist = mix(zenith*.75, horizon*.72, .17 + scatter*.83);
        color = mix(color, mist, haze);
        color += glow * pow(towardSun, 90.) * .37;
        float floorMist = smoothstep(85., 510., length(ray)) * exp(-max(vPosition.y-20.,0.) * .021);
        color = mix(color,horizon*.61, floorMist * .87);
        // Alpha marks haze of its own, which the pipeline's fog must not cover again.
        gl_FragColor = vec4(color,${ALPHA_OWN_HAZE.toFixed(1)});
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
  });

  const group = new THREE.Group();
  group.name = "ridges";
  const sectorSides = sides / RIDGE_SECTORS;
  const localStride = sectorSides + 1;
  const vertexCount = localStride * (rings + 1);
  const indexCount = sectorSides * rings * 6;
  for (let s = 0; s < RIDGE_SECTORS; s++) {
    const c0 = s * sectorSides;
    const sectorPos = new Float32Array(vertexCount * 3);
    const sectorNorm = new Float32Array(vertexCount * 3);
    for (let row = 0; row <= rings; row++) {
      for (let lc = 0; lc <= sectorSides; lc++) {
        const src = row * stride + c0 + lc;
        const dst3 = (row * localStride + lc) * 3;
        sectorPos[dst3] = positions.getX(src);
        sectorPos[dst3 + 1] = positions.getY(src);
        sectorPos[dst3 + 2] = positions.getZ(src);
        sectorNorm[dst3] = normals.getX(src);
        sectorNorm[dst3 + 1] = normals.getY(src);
        sectorNorm[dst3 + 2] = normals.getZ(src);
      }
    }
    const indices = new Uint16Array(indexCount);
    let k = 0;
    for (let row = 0; row < rings; row++) {
      for (let lc = 0; lc < sectorSides; lc++) {
        const a = row * localStride + lc;
        const b = a + 1;
        const c = a + localStride;
        const d = c + 1;
        indices[k++] = a;
        indices[k++] = c;
        indices[k++] = b;
        indices[k++] = c;
        indices[k++] = d;
        indices[k++] = b;
      }
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(sectorPos, 3));
    geometry.setAttribute("normal", new THREE.BufferAttribute(sectorNorm, 3));
    geometry.setIndex(new THREE.BufferAttribute(indices, 1));
    geometry.computeBoundingSphere();
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = `ridges_${s}`;
    // Draw after opaque terrain/track/forest, before sky (1000), so Early-Z skips occluded ridge pixels.
    mesh.renderOrder = 900;
    mesh.userData.owned = true;
    group.add(mesh);
  }
  full.dispose();
  return group;
}
