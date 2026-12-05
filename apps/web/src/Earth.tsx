import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import './earth.css';

/** Decorative Three.js Earth. No backend or external requests at runtime. */
export default function Earth({ paused = false }: { paused?: boolean }) {
  const mount = useRef<HTMLDivElement>(null);
  const pauseRef = useRef(paused);
  const redraw = useRef<(() => void) | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    pauseRef.current = paused;
    redraw.current?.();
  }, [paused]);

  useEffect(() => {
    const host = mount.current;
    if (!host) return;
    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true, powerPreference: 'low-power' });
    } catch {
      // Static CSS globe remains underneath when WebGL is unavailable.
      return;
    }
    let disposed = false;
    let frame = 0;
    let lastTime = 0;
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, window.innerWidth < 700 ? 1.5 : 2));
    renderer.setClearColor(0x000000, 0);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    host.appendChild(renderer.domElement);
    const scene = new THREE.Scene();
    const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 100);
    camera.position.z = 5;
    const globe = new THREE.Group();
    globe.rotation.z = -0.12;
    scene.add(globe);
    const geometry = new THREE.SphereGeometry(1, 128, 96);
    const material = new THREE.MeshBasicMaterial({ color: 0xffffff });
    const earth = new THREE.Mesh(geometry, material);
    earth.rotation.y = -0.75;
    earth.rotation.x = 1.30;
    globe.add(earth);
    const atmosphereGeometry = new THREE.SphereGeometry(1.005, 96, 64);
    const atmosphereMaterial = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      vertexShader: `
        varying vec3 vNormal;
        void main() {
          vNormal = normalize(normalMatrix * normal);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        varying vec3 vNormal;
        void main() {
          float rim = pow(1.0 - max(dot(normalize(vNormal), vec3(0.0, 0.0, 1.0)), 0.0), 4.0);
          gl_FragColor = vec4(0.75, 0.95, 1.0, rim * 0.075);
        }
      `,
    });
    globe.add(new THREE.Mesh(atmosphereGeometry, atmosphereMaterial));
    const cloudsGeometry = new THREE.SphereGeometry(1.0015, 96, 64);
    const cloudsMaterial = new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.055, depthWrite: false, color: 0xffffff });
    const clouds = new THREE.Mesh(cloudsGeometry, cloudsMaterial);
    clouds.rotation.copy(earth.rotation);
    clouds.visible = false;
    globe.add(clouds);
    const render = () => {
      if (!disposed && !document.hidden) renderer.render(scene, camera);
    };
    const resize = () => {
      const width = window.innerWidth;
      const height = window.innerHeight;
      const aspect = width / height;
      renderer.setPixelRatio(Math.min(window.devicePixelRatio, width < 700 ? 1.5 : 2));
      renderer.setSize(width, height);
      camera.left = -aspect;
      camera.right = aspect;
      camera.updateProjectionMatrix();
      // Radius 2.2 viewport widths. Horizon at 66vh in the center,
      // ~76vh at desktop edges: a shallow planetary cap, never a floating orb.
      const radius = aspect * 4.4;
      globe.scale.setScalar(radius);
      globe.position.set(0, -0.32 - radius, 0);
      camera.position.z = radius + 5;
      camera.far = radius * 4 + 20;
      camera.updateProjectionMatrix();
      render();
    };
    const tick = (time: number) => {
      frame = 0;
      if (disposed || document.hidden || motion.matches || pauseRef.current) return;
      const delta = lastTime ? Math.min((time - lastTime) / 1000, 0.1) : 0;
      lastTime = time;
      earth.rotation.y += delta * 0.005;
      clouds.rotation.y += delta * 0.006;
      render();
      frame = window.requestAnimationFrame(tick);
    };
    const synchronize = () => {
      window.cancelAnimationFrame(frame);
      frame = 0;
      lastTime = 0;
      render();
      if (!disposed && !document.hidden && !motion.matches && !pauseRef.current) frame = window.requestAnimationFrame(tick);
    };
    redraw.current = synchronize;
    const loader = new THREE.TextureLoader();
    let dayTexture: THREE.Texture | undefined;
    dayTexture = loader.load(`${import.meta.env.BASE_URL}assets/planet-terrain-v3.png`, (loaded) => {
      if (disposed) { loaded.dispose(); return; }
      loaded.colorSpace = THREE.SRGBColorSpace;
      material.map = loaded;
      loaded.anisotropy = Math.min(renderer.capabilities.getMaxAnisotropy(), 16);
      loaded.wrapS = loaded.wrapT = THREE.RepeatWrapping;
      loaded.repeat.set(3.5, 3.5);
      loaded.generateMipmaps = true;
      loaded.minFilter = THREE.LinearMipmapLinearFilter;
      loaded.magFilter = THREE.LinearFilter;
      loaded.needsUpdate = true;
      material.needsUpdate = true;
      resize();
      setReady(true);
      synchronize();
    }, undefined, () => {
      if (!disposed) setReady(false);
    });
    const cloudsTexture = loader.load(`${import.meta.env.BASE_URL}assets/earth-clouds.png`, (loaded) => {
      if (disposed) { loaded.dispose(); return; }
      clouds.visible = true;
      cloudsMaterial.alphaMap = loaded;
      cloudsMaterial.needsUpdate = true;
      render();
    });
    const lost = (event: Event) => {
      event.preventDefault();
      cancelAnimationFrame(frame);
      setReady(false);
    };
    const restored = () => { setReady(true); synchronize(); };
    renderer.domElement.addEventListener('webglcontextlost', lost);
    renderer.domElement.addEventListener('webglcontextrestored', restored);
    window.addEventListener('resize', resize);
    document.addEventListener('visibilitychange', synchronize);
    motion.addEventListener('change', synchronize);
    resize();
    return () => {
      disposed = true;
      redraw.current = null;
      window.cancelAnimationFrame(frame);
      window.removeEventListener('resize', resize);
      document.removeEventListener('visibilitychange', synchronize);
      motion.removeEventListener('change', synchronize);
      renderer.domElement.removeEventListener('webglcontextlost', lost);
      renderer.domElement.removeEventListener('webglcontextrestored', restored);
      cloudsGeometry.dispose();
      cloudsMaterial.dispose();
      cloudsTexture.dispose();
      geometry.dispose();
      atmosphereGeometry.dispose();
      material.dispose();
      atmosphereMaterial.dispose();
      dayTexture?.dispose();
      renderer.dispose();
      renderer.domElement.remove();
    };
  }, []);

  return <div className={`earth-scene${ready ? ' earth-scene--ready' : ''}`} aria-hidden="true">

    <div className="earth-fallback" />
    <div className="earth-webgl" ref={mount} />
    <div className="earth-vignette" />
  </div>;
}
