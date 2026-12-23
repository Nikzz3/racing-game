import * as THREE from "three";

/** Half the width of the square around the car whose shadows are redrawn every frame. */
export const NEAR_SHADOW_EXTENT = 40;
export const NEAR_SHADOW_DEPTH = 400;
/** World metres of penumbra per metre between a caster and the ground; the real sun is 0.0093. */
const SUN_SOFTNESS = 0.018;
/** Share of the sun that filters through a canopy far above the ground it shades. */
const CANOPY_LIGHT = 0.36;

/** Linear HDR in, display-linear out. AgX rolls highlights off without the hue shifts of a
 * per-channel curve; the grade after it restores the warmth and contrast of the art. */
const FILMIC = /* glsl */ `
vec3 CustomToneMapping( vec3 color ) {
  color = AgXToneMapping( color );
  // Contrast around middle grey, then split toning: cool sky light in the shadows, warm sun above.
  vec3 graded = 0.18 * pow( color / 0.18, vec3( 1.36 ) );
  float luma = dot( graded, vec3( 0.2126, 0.7152, 0.0722 ) );
  graded = mix( vec3( luma ), graded, 1.22 );
  graded *= mix( vec3( 0.94, 1.0, 1.08 ), vec3( 1.02, 1.0, 0.98 ), smoothstep( 0.0, 0.3, luma ) );
  return clamp( graded, 0.0, 1.0 );
}`;

const SUN_SHADOW = /* glsl */ `
// How much of the sun reaches this fragment, for surfaces that let light through.
float sunVisible = 1.0;
#if defined( USE_SHADOWMAP ) && NUM_DIR_LIGHT_SHADOWS == 2
  // [ 0 ] follows the car and is redrawn every frame. [ 1 ] covers the circuit and is drawn once.
  float sunNoise() {
    // shadowRadius carries the frame's phase, so temporal anti-aliasing averages the pattern away.
    return fract( 52.9829189 * fract( dot( gl_FragCoord.xy, vec2( 0.06711056, 0.00583715 ) ) )
      + directionalLightShadows[ 0 ].shadowRadius );
  }
  vec2 sunDisk( float i, float count, float turn ) {
    float a = i * 2.39996323 + turn * 6.2831853;
    return vec2( cos( a ), sin( a ) ) * sqrt( ( i + fract( turn * 7.31 ) ) / count );
  }
  float sunDepth( sampler2D map, vec2 uv ) { return unpackRGBAToDepth( texture2D( map, uv ) ); }

  float circuitShadow( float turn ) {
    vec3 at = vDirectionalShadowCoord[ 1 ].xyz;
    if ( any( greaterThan( abs( at - 0.5 ), vec3( 0.5 ) ) ) ) return 1.0;
    at.z += directionalLightShadows[ 1 ].shadowBias;
    vec2 texel = 1.6 / directionalLightShadows[ 1 ].shadowMapSize;
    float lit = 0.0;
    for ( float i = 0.0; i < 6.0; i ++ )
      lit += step( at.z, sunDepth( directionalShadowMap[ 1 ], at.xy + sunDisk( i, 6.0, turn ) * texel ) );
    return mix( ${CANOPY_LIGHT}, 1.0, lit / 6.0 );
  }

  // Percentage-closer soft shadows: sharp where a tyre meets the road, soft where a treetop falls.
  float nearShadow( float turn, vec3 at ) {
    at.z += directionalLightShadows[ 0 ].shadowBias;
    const float METRES = ${(2 * NEAR_SHADOW_EXTENT).toFixed(1)};
    const float DEPTH = ${(NEAR_SHADOW_DEPTH - 1).toFixed(1)};
    float blockers = 0.0, depth = 0.0;
    for ( float i = 0.0; i < 10.0; i ++ ) {
      float d = sunDepth( directionalShadowMap[ 0 ], at.xy + sunDisk( i, 10.0, turn ) * ( 0.5 / METRES ) );
      if ( d < at.z ) { blockers ++; depth += d; }
    }
    if ( blockers == 0.0 ) return 1.0;
    float gap = ( at.z - depth / blockers ) * DEPTH;
    float texel = 1.2 / directionalLightShadows[ 0 ].shadowMapSize.x;
    float radius = clamp( gap * ${SUN_SOFTNESS} / METRES, texel, 0.5 / METRES );
    float lit = 0.0;
    for ( float i = 0.0; i < 12.0; i ++ )
      lit += step( at.z, sunDepth( directionalShadowMap[ 0 ], at.xy + sunDisk( i, 12.0, turn ) * radius ) );
    // A car or a barrier close by is solid; what shades from afar is treetops.
    return mix( ${CANOPY_LIGHT} * smoothstep( 12.0, 40.0, gap ), 1.0, lit / 12.0 );
  }

  vec2 leanDisk( float i, float count ) {
    return vec2( cos( i * 2.39996323 ), sin( i * 2.39996323 ) ) * sqrt( ( i + 0.5 ) / count );
  }

  // The lean filter, for GPUs that read textures slowly. All that stands still comes from the
  // circuit's map, so the near map holds only cars, and most of the road needs four reads of it.
  float leanSunlight( float turn, float depth ) {
    float sun = 1.0;
    // Turn a fixed pattern once instead of working out every direction.
    float angle = turn * 6.2831853, c = cos( angle ), k = sin( angle );
    mat2 spin = mat2( c, k, - k, c );
    vec3 far = vDirectionalShadowCoord[ 1 ].xyz;
    if ( all( lessThan( abs( far - 0.5 ), vec3( 0.5 ) ) ) ) {
      far.z += directionalLightShadows[ 1 ].shadowBias;
      vec2 texel = 1.6 / directionalLightShadows[ 1 ].shadowMapSize;
      #ifdef FOLIAGE
        const float TAPS = 1.0;
      #else
        const float TAPS = 3.0;
      #endif
      float lit = 0.0, gap = 0.0;
      for ( float i = 0.0; i < TAPS; i ++ ) {
        float d = sunDepth( directionalShadowMap[ 1 ], far.xy + spin * leanDisk( i, TAPS ) * texel );
        lit += step( far.z, d );
        gap = max( gap, far.z - d );
      }
      sun = mix( ${CANOPY_LIGHT} * smoothstep( 12.0, 40.0, gap * depth ), 1.0, lit / TAPS );
    }
    #ifndef FOLIAGE
      vec3 at = vDirectionalShadowCoord[ 0 ].xyz;
      if ( sun > 0.0 && directionalLightShadows[ 0 ].shadowIntensity > 0.0
        && all( lessThan( abs( at - 0.5 ), vec3( 0.49 ) ) ) ) {
        const float METRES = ${(2 * NEAR_SHADOW_EXTENT).toFixed(1)};
        at.z += directionalLightShadows[ 0 ].shadowBias;
        float blockers = 0.0, near = 0.0;
        for ( float i = 0.0; i < 4.0; i ++ ) {
          float d = sunDepth( directionalShadowMap[ 0 ], at.xy + spin * leanDisk( i, 4.0 ) * ( 0.3 / METRES ) );
          if ( d < at.z ) { blockers ++; near += d; }
        }
        if ( blockers > 0.0 ) {
          float gap = ( at.z - near / blockers ) * ${(NEAR_SHADOW_DEPTH - 1).toFixed(1)};
          float radius = clamp( gap * ${SUN_SOFTNESS} / METRES, 1.2 / directionalLightShadows[ 0 ].shadowMapSize.x, 0.3 / METRES );
          float lit = 0.0;
          for ( float i = 0.0; i < 5.0; i ++ )
            lit += step( at.z, sunDepth( directionalShadowMap[ 0 ], at.xy + spin * leanDisk( i, 5.0 ) * radius ) );
          sun *= lit / 5.0;
        }
      }
    #endif
    return sun;
  }

  float sunlight() {
    float turn = sunNoise();
    // The circuit's radius is three's default of 1, or the depth of its map in metres (circuitSun).
    float lean = directionalLightShadows[ 1 ].shadowRadius;
    if ( lean > 1.0 ) return leanSunlight( turn, lean );
    vec3 at = vDirectionalShadowCoord[ 0 ].xyz;
    vec2 edge = abs( at.xy - 0.5 );
    float inside = ( 1.0 - smoothstep( 0.43, 0.49, max( edge.x, edge.y ) ) )
      * step( abs( at.z - 0.5 ), 0.5 ) * directionalLightShadows[ 0 ].shadowIntensity;
    if ( inside >= 1.0 ) return nearShadow( turn, at );
    float lit = circuitShadow( turn );
    return inside > 0.0 ? mix( lit, nearShadow( turn, at ), inside ) : lit;
  }
#endif
`;

let installed = false;

/**
 * Teach three's own materials the game's light, once: every lit surface then agrees on the
 * sun's shadows and the film curve without carrying a shader patch of its own. Scenes with
 * one directional light (the Lobby's) keep three's shadow filter.
 */
export function installLight(): void {
  if (installed) return;
  installed = true;
  const chunk = THREE.ShaderChunk;
  chunk.tonemapping_pars_fragment = chunk.tonemapping_pars_fragment.replace(
    "vec3 CustomToneMapping( vec3 color ) { return color; }",
    FILMIC,
  );
  chunk.shadowmap_pars_fragment += SUN_SHADOW;
  chunk.lights_fragment_begin = chunk.lights_fragment_begin.replace(
    /(#if defined\( USE_SHADOWMAP \) && \( UNROLLED_LOOP_INDEX < NUM_DIR_LIGHT_SHADOWS \)\n)([\s\S]*?getShadow\( directionalShadowMap[^\n]*\n)(\s*#endif\n\s*)(RE_Direct\([^\n]*\n)/,
    `#if defined( USE_SHADOWMAP ) && NUM_DIR_LIGHT_SHADOWS == 2
      #if UNROLLED_LOOP_INDEX == 0
        sunVisible = receiveShadow ? sunlight() : 1.0;
        directLight.color *= sunVisible;
        $4
      #endif
    #else
    $1$2$3$4
    #endif
    `,
  );
}

/**
 * The black twin of the sun: it adds no light, only the shadow map of everything that never
 * moves. Drawn once per world, so ten thousand firs shade the circuit for the cost of a lookup.
 */
export function circuitSun(
  sunOffset: THREE.Vector3,
  bounds: THREE.Box3,
  width: number,
  lean = false,
): THREE.DirectionalLight {
  const light = new THREE.DirectionalLight(0x000000, 0);
  const forward = sunOffset.clone().normalize();
  const right = new THREE.Vector3().crossVectors(THREE.Object3D.DEFAULT_UP, forward).normalize();
  const up = new THREE.Vector3().crossVectors(forward, right);
  const view = new THREE.Box3();
  const corner = new THREE.Vector3();
  for (const x of [bounds.min.x, bounds.max.x])
    for (const y of [bounds.min.y, bounds.max.y])
      for (const z of [bounds.min.z, bounds.max.z]) {
        corner.set(x, y, z);
        view.expandByPoint(
          new THREE.Vector3(corner.dot(right), corner.dot(up), corner.dot(forward)),
        );
      }
  const middle = view.getCenter(new THREE.Vector3());
  const size = view.getSize(new THREE.Vector3());
  light.target.position
    .set(0, 0, 0)
    .addScaledVector(right, middle.x)
    .addScaledVector(up, middle.y)
    .addScaledVector(forward, middle.z);
  light.position.copy(light.target.position).addScaledVector(forward, size.z / 2 + 10);
  Object.assign(light.shadow.camera, {
    left: -size.x / 2,
    right: size.x / 2,
    top: size.y / 2,
    bottom: -size.y / 2,
    near: 1,
    far: size.z + 20,
  });
  light.shadow.camera.updateProjectionMatrix();
  // A low sun sees the ground edge-on, so the map is much wider than it is tall.
  const height = THREE.MathUtils.clamp((width * size.y * 1.4) / size.x, width / 8, width);
  light.shadow.mapSize.set(width, 2 ** Math.round(Math.log2(height)));
  light.shadow.bias = -0.0006;
  light.shadow.normalBias = 0.35;
  if (lean) light.shadow.radius = size.z + 19;
  light.shadow.autoUpdate = false;
  light.shadow.needsUpdate = true;
  light.castShadow = true;
  light.name = "circuit-sun";
  return light;
}
