import * as THREE from "three";
import { getMaterial } from "./models";

/** What a surface without textures of its own is made of. */
export type Finish = "concrete" | "rock" | "painted" | "cloth" | "leaves";

interface FinishLook {
  roughness: number;
  metalness?: number;
  /** Darkens colours that were chosen for the unlit look, to what the material really reflects. */
  tone?: number;
  /** A library surface projected in world space, for models that carry no UVs. */
  detail?: { material: string; metres: number; relief: number; contrast: number };
}

const FINISHES: Record<Finish, FinishLook> = {
  concrete: {
    roughness: 0.82,
    tone: 0.66,
    detail: { material: "concrete_floor_worn_001", metres: 3.2, relief: 1.1, contrast: 1.5 },
  },
  rock: {
    roughness: 0.92,
    detail: { material: "gravel_concrete", metres: 3.4, relief: 1.5, contrast: 1 },
  },
  painted: { roughness: 0.42, metalness: 0.15 },
  cloth: { roughness: 0.88 },
  leaves: { roughness: 0.78 },
};

/** Weak, because each world brings surfaces of its own that must go when it closes. */
const finished = new WeakMap<THREE.Material, Map<Finish, THREE.MeshStandardMaterial>>();

type Shader = Parameters<THREE.Material["onBeforeCompile"]>[0];

/** Light that passes through a leaf or a flag when the sun stands behind it. */
export function translucent(shader: Shader, strength: number): void {
  shader.fragmentShader = shader.fragmentShader.replace(
    "#include <lights_fragment_end>",
    `#include <lights_fragment_end>
    #if NUM_DIR_LIGHTS > 0
      float behind = pow( max( dot( - geometryViewDir, directionalLights[ 0 ].direction ), 0.0 ), 3.0 );
      reflectedLight.directDiffuse += directionalLights[ 0 ].color * diffuseColor.rgb
        * ( 0.05 + behind ) * ${strength.toFixed(2)} * sunVisible;
    #endif`,
  );
}

/** Colour, relief and roughness of a library surface along the three world axes. */
function project(
  shader: Shader,
  source: THREE.MeshStandardMaterial,
  detail: NonNullable<FinishLook["detail"]>,
) {
  shader.uniforms.detailMap = { value: source.map };
  shader.uniforms.detailNormal = { value: source.normalMap };
  shader.vertexShader = `varying vec3 vDetailAt;\n${shader.vertexShader.replace(
    "#include <project_vertex>",
    `#include <project_vertex>
    vec4 detailAt = vec4( transformed, 1.0 );
    #ifdef USE_BATCHING
      detailAt = batchingMatrix * detailAt;
    #endif
    #ifdef USE_INSTANCING
      detailAt = instanceMatrix * detailAt;
    #endif
    vDetailAt = ( modelMatrix * detailAt ).xyz / ${detail.metres.toFixed(2)};`,
  )}`;
  shader.fragmentShader = `uniform sampler2D detailMap, detailNormal;
    varying vec3 vDetailAt;
    ${shader.fragmentShader
      .replace(
        "#include <map_fragment>",
        `#include <map_fragment>
        vec3 detailAxis = abs( inverseTransformDirection( normalize( vNormal ), viewMatrix ) );
        detailAxis = pow( detailAxis, vec3( 6.0 ) );
        detailAxis /= detailAxis.x + detailAxis.y + detailAxis.z;
        vec3 detailColor = texture2D( detailMap, vDetailAt.zy ).rgb * detailAxis.x
          + texture2D( detailMap, vDetailAt.xz ).rgb * detailAxis.y
          + texture2D( detailMap, vDetailAt.xy ).rgb * detailAxis.z;
        // Relative to the texture's own average, so the model keeps the colour it was given.
        vec3 detailMean = textureLod( detailMap, vec2( 0.5 ), 12.0 ).rgb;
        diffuseColor.rgb *= max( mix( vec3( 1.0 ), detailColor / detailMean, ${detail.contrast.toFixed(2)} ), 0.15 );`,
      )
      .replace(
        "#include <normal_fragment_maps>",
        `#include <normal_fragment_maps>
        vec3 nx = texture2D( detailNormal, vDetailAt.zy ).xyz * 2.0 - 1.0;
        vec3 ny = texture2D( detailNormal, vDetailAt.xz ).xyz * 2.0 - 1.0;
        vec3 nz = texture2D( detailNormal, vDetailAt.xy ).xyz * 2.0 - 1.0;
        vec3 relief = vec3( 0.0, nx.y, nx.x ) * detailAxis.x + vec3( ny.x, 0.0, ny.y ) * detailAxis.y
          + vec3( nz.x, nz.y, 0.0 ) * detailAxis.z;
        normal = normalize( normal + mat3( viewMatrix ) * relief * ${detail.relief.toFixed(2)} );`,
      )}`;
}

/**
 * The physically based counterpart of a matte library surface: lit by the sky probe, with
 * real relief where it has a material to take it from. Shared, like the surfaces it replaces.
 */
export function physical(source: THREE.Material, finish: Finish): THREE.Material {
  if (!(source instanceof THREE.MeshLambertMaterial)) return source;
  const finishes = finished.get(source) ?? new Map<Finish, THREE.MeshStandardMaterial>();
  finished.set(source, finishes);
  const cached = finishes.get(finish);
  if (cached) return cached;
  const { roughness, metalness = 0, tone = 1, detail } = FINISHES[finish];
  const material = new THREE.MeshStandardMaterial({
    name: source.name,
    color: source.color.clone().multiplyScalar(tone),
    map: source.map,
    vertexColors: source.vertexColors,
    emissive: source.emissive,
    emissiveIntensity: source.emissiveIntensity,
    side: source.side,
    flatShading: source.flatShading,
    alphaTest: source.alphaTest,
    roughness,
    metalness,
  });
  const surface = detail && getMaterial(detail.material);
  material.onBeforeCompile = (shader, renderer) => {
    source.onBeforeCompile(shader, renderer);
    if (surface?.map && surface.normalMap && detail) project(shader, surface, detail);
    if (finish === "leaves" || finish === "cloth") translucent(shader, 0.35);
  };
  material.customProgramCacheKey = () =>
    `${finish}|${Boolean(surface)}|${source.customProgramCacheKey()}`;
  finishes.set(finish, material);
  return material;
}

/** Give every matte part below `root` a physical finish. */
export function finishSurfaces(root: THREE.Object3D, finish: Finish): void {
  root.traverse((part) => {
    if (part instanceof THREE.Mesh && !Array.isArray(part.material))
      part.material = physical(part.material as THREE.Material, finish);
  });
}
