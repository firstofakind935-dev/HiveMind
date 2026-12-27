import { useEffect, useRef, useState } from 'react';
import * as three from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { DDSLoader } from 'three/examples/jsm/loaders/DDSLoader.js';
import { GLTFLoader, type GLTFParser } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MTLLoader } from 'three/examples/jsm/loaders/MTLLoader.js';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import type { Listed } from './Files.tsx';

interface Loaded { root: three.Object3D; clips: three.AnimationClip[]; /** Textures in a format we can't show. */ blank?: number }

async function read(url: string, manager: three.LoadingManager): Promise<Loaded> {
  if (/\.stl$/i.test(url)) {
    const shape = await new STLLoader(manager).loadAsync(url);
    if (!shape.hasAttribute('normal')) shape.computeVertexNormals();
    const root = new three.Mesh(shape, new three.MeshStandardMaterial({ color: '#b9b4c9', roughness: 0.6, side: three.DoubleSide }));
    root.rotation.x = -Math.PI / 2; // STL files point up along z
    return { root, clips: [] };
  }
  const folder = url.slice(0, url.lastIndexOf('/') + 1);
  if (/\.obj$/i.test(url)) {
    const text = String(await new three.FileLoader(manager).loadAsync(url));
    const loader = new OBJLoader(manager);
    const colors = /^mtllib\s+(.+?)\s*$/m.exec(text)?.[1];
    if (colors) try { loader.setMaterials(await new MTLLoader(manager).setPath(folder).loadAsync(encodeURIComponent(colors))); } catch { /* listed as missing */ }
    return { root: loader.parse(text), clips: [] };
  }
  const dds = new DDSLoader(manager);
  manager.addHandler(/\.dds$/i, dds);
  const loader = new GLTFLoader(manager);
  // How Flight Simulator models point at their textures.
  loader.register((parser: GLTFParser) => ({ name: 'MSFT_texture_dds', loadTexture: (i: number) => {
    const source = parser.json.textures[i].extensions?.MSFT_texture_dds?.source;
    return source === undefined ? null : parser.loadTextureImage(i, source, dds);
  } }));
  const model = await loader.loadAsync(url);
  const blank = new Set<three.Texture>();
  // shortcut: only the older DDS kinds (DXT1, 3 and 5) show, add BC5 and BC7 when real models need them.
  for (const m of new Set(meshes(model.scene).flatMap((o) => o.material))) for (const [k, t] of Object.entries(m)) if (t instanceof three.CompressedTexture) {
    if (!t.mipmaps?.length) { blank.add(t); Object.assign(m, { [k]: null }); } else if (t.mipmaps.length === 1) t.minFilter = three.LinearFilter;
  }
  return { root: model.scene, clips: model.animations, blank: blank.size };
}

/** Everything that is drawn: also lines and points. */
function meshes(root: three.Object3D): three.Mesh[] {
  const all: three.Mesh[] = [];
  root.traverse((o) => { if ((o as three.Mesh).geometry) all.push(o as three.Mesh); });
  return all;
}

function free(root: three.Object3D): void {
  for (const { geometry, material } of meshes(root)) {
    geometry.dispose();
    for (const m of [material].flat()) { for (const v of Object.values(m)) if (v instanceof three.Texture) v.dispose(); m.dispose(); }
  }
}

/** One model on one canvas. Moving parts are the model's own animations. */
class Stage {
  private readonly renderer: three.WebGLRenderer;
  private readonly scene = new three.Scene();
  private readonly camera = new three.PerspectiveCamera(40, 1, 0.01, 1000);
  private readonly controls: OrbitControls;
  private readonly watch: ResizeObserver;
  private mixer: three.AnimationMixer | null = null;
  private root: three.Object3D | null = null;
  private stale = true;
  private last = 0;
  readonly playing = new Set<string>();
  /** Told while a part moves by itself. */
  onMove: () => void = () => {};

  constructor(canvas: HTMLCanvasElement) {
    this.renderer = new three.WebGLRenderer({ canvas, antialias: true, alpha: true });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    this.renderer.toneMapping = three.ACESFilmicToneMapping;
    const light = new three.PMREMGenerator(this.renderer);
    this.scene.environment = light.fromScene(new RoomEnvironment(), 0.04).texture;
    light.dispose();
    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.addEventListener('change', () => { this.stale = true; });
    this.watch = new ResizeObserver(() => {
      const { clientWidth: w, clientHeight: h } = canvas.parentElement!;
      if (!w || !h) return;
      this.renderer.setSize(w, h);
      this.camera.aspect = w / h; this.camera.updateProjectionMatrix();
      this.stale = true;
    });
    this.watch.observe(canvas.parentElement!);
    this.renderer.setAnimationLoop((now) => {
      const step = Math.min((now - this.last) / 1000, 0.1);
      this.last = now;
      if (this.playing.size) { this.mixer?.update(step); this.onMove(); } else if (!this.stale) return;
      this.stale = false;
      this.renderer.render(this.scene, this.camera);
    });
  }

  /** A new version of the same model keeps the camera and the moved parts. */
  show({ root, clips }: Loaded): void {
    const before = this.root;
    const at = new Map(this.clips.map((c) => [c.name, this.time(c)]));
    if (before) { this.scene.remove(before); free(before); }
    this.root = root; this.clips = clips;
    this.scene.add(root);
    this.mixer = new three.AnimationMixer(root);
    const kept = [...this.playing];
    this.playing.clear();
    for (const c of clips) { const t = at.get(c.name); if (t) this.move(c, Math.min(t, c.duration)); if (kept.includes(c.name)) this.play(c, true); }
    if (!before) this.reset();
    this.stale = true;
  }
  clips: three.AnimationClip[] = [];

  reset(): void {
    const box = new three.Box3().setFromObject(this.root!);
    const middle = box.getCenter(new three.Vector3());
    const size = box.getSize(new three.Vector3()).length() || 1;
    this.camera.near = size / 1000; this.camera.far = size * 20; this.camera.updateProjectionMatrix();
    this.camera.position.copy(middle).add(new three.Vector3(0.75, 0.4, 0.9).normalize().multiplyScalar(size * 1.15));
    this.controls.target.copy(middle);
    this.controls.update();
    this.stale = true;
  }

  time(c: three.AnimationClip): number { return this.mixer?.existingAction(c)?.time ?? 0; }
  /** A part joins in when it is first moved, so parts that share a joint don't fight. */
  move(c: three.AnimationClip, time: number): void {
    this.playing.delete(c.name);
    const a = this.mixer!.clipAction(c).play();
    a.paused = true; a.time = time;
    this.mixer!.update(0);
    this.stale = true;
  }
  play(c: three.AnimationClip, on: boolean): void {
    this.mixer!.clipAction(c).play().paused = !on;
    if (on) this.playing.add(c.name); else this.playing.delete(c.name);
  }
  rest(): void { this.playing.clear(); this.mixer?.stopAllAction(); this.stale = true; }

  close(): void {
    this.renderer.setAnimationLoop(null);
    this.watch.disconnect(); this.controls.dispose();
    if (this.root) free(this.root);
    this.scene.environment?.dispose();
    this.renderer.dispose(); this.renderer.forceContextLoss();
  }
}

export default function Model({ base, path, files }: { base: string; path: string; files: Listed[] }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const stage = useRef<Stage | null>(null);
  /** The files this model is made of, with the version that is on screen. */
  const used = useRef(new Map<string, string>());
  /** Something was missing, so any new file may be the one. */
  const gaps = useRef(false);
  const turn = useRef(0);
  const [clips, setClips] = useState<three.AnimationClip[] | null>(null);
  const [problem, setProblem] = useState('');
  const [, bump] = useState(0);

  useEffect(() => {
    try { stage.current = new Stage(canvas.current!); } catch { setProblem('This PC cannot show 3D here.'); return; }
    stage.current.onMove = () => bump((n) => n + 1);
    return () => { turn.current++; stage.current?.close(); stage.current = null; };
  }, []);

  const changed = gaps.current || [...used.current].some(([p, stamp]) => files.find((f) => f.path === p)?.stamp !== stamp);
  useEffect(() => {
    if (!stage.current || (used.current.size && !changed)) return;
    const mine = ++turn.current;
    const parts = new Map<string, string>();
    const missing = new Set<string>();
    const manager = new three.LoadingManager(undefined, undefined, (url) => { if (!url.startsWith('blob:')) missing.add(decodeURIComponent(url.split('/').at(-1)!).slice(0, 60)); });
    const low = new Map(files.map((f) => [f.path.toLowerCase(), f]));
    manager.setURLModifier((url) => {
      if (/^(blob|data):/.test(url)) return url;
      let want = '';
      try { want = decodeURIComponent(new URL(url, location.href).pathname.slice(base.length)).toLowerCase(); } catch { return url; }
      // Flight Simulator names a texture without its folder, so look for it in the whole project.
      const name = `/${want.split('/').at(-1)}`;
      const file = low.get(want) ?? files.find((f) => `/${f.path}`.toLowerCase().endsWith(name));
      if (!file) return url;
      parts.set(file.path, file.stamp);
      return base + file.path.split('/').map(encodeURIComponent).join('/');
    });
    gaps.current = false;
    // Set first, so a broken file is tried again when it changes and not all the time.
    used.current = new Map([[path, files.find((f) => f.path === path)?.stamp ?? '']]);
    read(base + path.split('/').map(encodeURIComponent).join('/'), manager).then((model) => {
      if (mine !== turn.current) { free(model.root); return; }
      stage.current!.show(model);
      setClips(model.clips);
      setProblem(model.blank ? `${model.blank} ${model.blank === 1 ? 'texture is' : 'textures are'} in a format HiveMind cannot show yet, so parts look plain.` : '');
    }, (e: Error) => {
      if (mine === turn.current) setProblem(/DRACO|KTX2|Meshopt/i.test(e.message) ? 'This model is compressed in a way HiveMind cannot read. Export it again without compression.' : `This model could not be opened. ${missing.size ? `Missing: ${[...missing].join(', ')}` : e.message.slice(0, 200)}`);
    }).finally(() => {
      if (mine !== turn.current) return;
      used.current = new Map([...used.current, ...parts]);
      gaps.current = missing.size > 0;
      if (missing.size) setProblem((p) => p || `Not found or not readable: ${[...missing].slice(0, 5).join(', ')}${missing.size > 5 ? ` and ${missing.size - 5} more` : ''}`);
    });
  }, [changed, files]);

  const s = stage.current;
  return (
    <div className="model">
      <div className="stage"><canvas ref={canvas} aria-label={`3D model ${path}`} />{!clips && !problem && <p className="hint">Opening the model.</p>}</div>
      {problem && <p className="strip bad" role="alert">{problem}</p>}
      {clips && s && <div className="parts">
        <div className="row"><b>Moving parts</b><button onClick={() => s.reset()}>Reset view</button>{clips.length > 0 && <button onClick={() => { s.rest(); bump((n) => n + 1); }}>Reset parts</button>}<span className="hint">Drag to turn, scroll to zoom, right-drag to move.</span></div>
        {clips.length === 0 && <p className="hint">This model has no animations, so nothing can move.</p>}
        <ul>{clips.map((c, i) => (
          <li key={i}>
            <button aria-label={`${s.playing.has(c.name) ? 'Pause' : 'Play'} ${c.name}`} onClick={() => { s.play(c, !s.playing.has(c.name)); bump((n) => n + 1); }}>{s.playing.has(c.name) ? 'Pause' : 'Play'}</button>
            <label><span title={c.name}>{c.name || `Part ${i + 1}`}</span><input type="range" min="0" max={c.duration || 1} step="any" value={s.time(c)} onChange={(e) => { s.move(c, Number(e.target.value)); bump((n) => n + 1); }} /></label>
          </li>
        ))}</ul>
      </div>}
    </div>
  );
}
