/**
 * EmergencyNet 3D Disaster-Response Digital Twin (Three.js + 2D Canvas WebGL Fallback)
 * Uses backend coordinates, 10 nodes, 13 links, connectivity, and route results as single source of truth.
 */
(function (global) {
  "use strict";

  const WORLD_SCALE = 0.08;
  const CENTER_X = 975;
  const CENTER_Y = 475;

  const RIVER_CONTROL_POINTS = [
    [-86, -10],
    [-54, -18],
    [-30, -25],
    [-12, -16],
    [16, -12],
    [46, -20],
    [86, -10],
  ];

  function toWorld(x, y) {
    return {
      wx: (x - CENTER_X) * WORLD_SCALE,
      wz: (y - CENTER_Y) * WORLD_SCALE,
    };
  }

  function distToSegmentSq(px, pz, ax, az, bx, bz) {
    const dx = bx - ax;
    const dz = bz - az;
    const lenSq = dx * dx + dz * dz;
    if (lenSq === 0) return (px - ax) * (px - ax) + (pz - az) * (pz - az);
    let t = ((px - ax) * dx + (pz - az) * dz) / lenSq;
    t = Math.max(0, Math.min(1, t));
    const cx = ax + t * dx;
    const cz = az + t * dz;
    return (px - cx) * (px - cx) + (pz - cz) * (pz - cz);
  }

  function minRiverDistSq(wx, wz) {
    let minSq = Infinity;
    for (let i = 0; i < RIVER_CONTROL_POINTS.length - 1; i++) {
      const a = RIVER_CONTROL_POINTS[i];
      const b = RIVER_CONTROL_POINTS[i + 1];
      const d = distToSegmentSq(wx, wz, a[0], a[1], b[0], b[1]);
      if (d < minSq) minSq = d;
    }
    return minSq;
  }

  function createTerrainHeightFn(nodes) {
    const pads = (nodes || []).map((n) => toWorld(n.x, n.y));

    function rawHeight(wx, wz) {
      const rolling =
        2.1 +
        1.4 * Math.sin(wx * 0.045) * Math.cos(wz * 0.055) +
        0.85 * Math.cos((wx - wz) * 0.06);

      const edgeX = Math.max(0, Math.abs(wx) - 64) * 0.28;
      const edgeZ = Math.max(0, Math.abs(wz) - 30) * 0.32;
      const ridge = Math.min(8.5, edgeX + edgeZ);

      const rDistSq = minRiverDistSq(wx, wz);
      const riverCarve = 2.15 * Math.exp(-rDistSq / 26);

      // Gentle floodplain depression around T1 (-30, -22)
      const t1Dx = wx - -30;
      const t1Dz = wz - -22;
      const t1Basin = 1.1 * Math.exp(-(t1Dx * t1Dx + t1Dz * t1Dz) / 55);

      return Math.max(-0.45, rolling + ridge - riverCarve - t1Basin);
    }

    return function getHeight(wx, wz) {
      let h = rawHeight(wx, wz);
      for (let i = 0; i < pads.length; i++) {
        const p = pads[i];
        const dSq = (wx - p.wx) * (wx - p.wx) + (wz - p.wz) * (wz - p.wz);
        if (dSq < 25) {
          const padH = Math.max(0.45, rawHeight(p.wx, p.wz));
          const blend = Math.exp(-dSq / 7.5);
          h = h * (1 - blend) + padH * blend;
        }
      }
      return h;
    };
  }

  function makeLabelTexture(text, bgColor, borderColor) {
    const canvas = document.createElement("canvas");
    canvas.width = 256;
    canvas.height = 84;
    const ctx = canvas.getContext("2d");

    ctx.fillStyle = bgColor || "rgba(244, 246, 241, 0.94)";
    ctx.strokeStyle = borderColor || "#245B45";
    ctx.lineWidth = 4;

    const r = 14;
    ctx.beginPath();
    ctx.moveTo(r, 6);
    ctx.lineTo(250 - r, 6);
    ctx.quadraticCurveTo(250, 6, 250, 6 + r);
    ctx.lineTo(250, 78 - r);
    ctx.quadraticCurveTo(250, 78, 250 - r, 78);
    ctx.lineTo(r, 78);
    ctx.quadraticCurveTo(6, 78, 6, 78 - r);
    ctx.lineTo(6, 6 + r);
    ctx.quadraticCurveTo(6, 6, r, 6);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    const lines = String(text).split("\n");
    ctx.fillStyle = "#1B2A22";
    ctx.textAlign = "center";
    ctx.font = "bold 24px Inter, Segoe UI, sans-serif";
    ctx.fillText(lines[0] || "", 128, 36);
    if (lines[1]) {
      ctx.font = "600 18px Inter, Segoe UI, sans-serif";
      ctx.fillStyle = "#3E5246";
      ctx.fillText(lines[1], 128, 63);
    }

    const tex = new THREE.CanvasTexture(canvas);
    tex.needsUpdate = true;
    return tex;
  }

  function hasWebGL() {
    try {
      const testCanvas = document.createElement("canvas");
      return !!(
        testCanvas.getContext("webgl2") ||
        testCanvas.getContext("webgl") ||
        testCanvas.getContext("experimental-webgl")
      );
    } catch (_e) {
      return false;
    }
  }

  class EmergencyTwin3D {
    constructor(containerEl, callbacks = {}) {
      this.container = containerEl;
      this.callbacks = callbacks;
      this.network = null;
      this.highlightedPath = [];
      this.highlightedLinks = [];
      this.activePacketMsg = null;
      this.queuedVisualMsg = null;
      this.layerVisibility = {
        terrain: true,
        water: true,
        roads: true,
        buildings: true,
        nodes: true,
        links: true,
        packets: true,
        disasters: true,
      };
      this.isFallback2D = typeof THREE === "undefined" || !hasWebGL();

      if (this.isFallback2D) {
        this._initFallback2D();
      } else {
        this._initThree();
      }
    }

    /* ---------------- 3D THREE.JS MODE ---------------- */
    _initThree() {
      const width = this.container.clientWidth || 900;
      const height = this.container.clientHeight || 560;

      this.scene = new THREE.Scene();
      this.scene.background = new THREE.Color(0xdbeaf0);
      this.scene.fog = new THREE.FogExp2(0xdbeaf0, 0.0042);

      this.camera = new THREE.PerspectiveCamera(44, width / height, 0.5, 450);
      this.defaultCamPos = new THREE.Vector3(0, 56, 72);
      this.defaultTarget = new THREE.Vector3(0, 1, 2);
      this.camera.position.copy(this.defaultCamPos);

      this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
      this.renderer.setSize(width, height);
      this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      this.renderer.shadowMap.enabled = true;
      this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;

      this.container.innerHTML = "";
      this.container.appendChild(this.renderer.domElement);

      this.controls = new THREE.OrbitControls(this.camera, this.renderer.domElement);
      this.controls.target.copy(this.defaultTarget);
      this.controls.enableDamping = true;
      this.controls.dampingFactor = 0.07;
      this.controls.maxPolarAngle = Math.PI * 0.46;
      this.controls.minDistance = 18;
      this.controls.maxDistance = 165;
      this.controls.update();

      // Natural Daylight Lighting
      const hemi = new THREE.HemisphereLight(0xf4f6f1, 0x5c7258, 0.78);
      this.scene.add(hemi);

      const sun = new THREE.DirectionalLight(0xfff8ea, 1.05);
      sun.position.set(48, 72, 36);
      sun.castShadow = true;
      sun.shadow.mapSize.width = 1024;
      sun.shadow.mapSize.height = 1024;
      sun.shadow.camera.near = 10;
      sun.shadow.camera.far = 200;
      const d = 80;
      sun.shadow.camera.left = -d;
      sun.shadow.camera.right = d;
      sun.shadow.camera.top = d;
      sun.shadow.camera.bottom = -d;
      this.scene.add(sun);

      // 8 Visual Layers
      this.layers = {
        terrain: new THREE.Group(),
        water: new THREE.Group(),
        roads: new THREE.Group(),
        buildings: new THREE.Group(),
        nodes: new THREE.Group(),
        links: new THREE.Group(),
        packets: new THREE.Group(),
        disasters: new THREE.Group(),
      };
      Object.values(this.layers).forEach((g) => this.scene.add(g));

      this.nodeViews = new Map();
      this.linkViews = new Map();
      this.interactiveTargets = [];
      this.getHeight = createTerrainHeightFn([]);
      this.envBuilt = false;

      this.raycaster = new THREE.Raycaster();
      this.pointerDownPos = null;
      this.clock = new THREE.Clock();
      this.packetProgress = 0;

      this._onPointerDown = (e) => {
        this.pointerDownPos = { x: e.clientX, y: e.clientY };
      };

      this._onPointerUp = (e) => {
        if (!this.pointerDownPos) return;
        const dx = e.clientX - this.pointerDownPos.x;
        const dy = e.clientY - this.pointerDownPos.y;
        this.pointerDownPos = null;
        if (Math.hypot(dx, dy) > 5) return;
        this._handlePick(e.clientX, e.clientY);
      };

      this._onResize = () => this.resize();

      this.renderer.domElement.addEventListener("pointerdown", this._onPointerDown);
      this.renderer.domElement.addEventListener("pointerup", this._onPointerUp);
      window.addEventListener("resize", this._onResize);

      this._animFrame = null;
      const renderLoop = () => {
        this._animFrame = requestAnimationFrame(renderLoop);
        const dt = Math.min(this.clock.getDelta(), 0.05);
        this.controls.update();
        this._updateAnimations(dt);
        this.renderer.render(this.scene, this.camera);
      };
      renderLoop();
    }

    _handlePick(clientX, clientY) {
      if (!this.interactiveTargets.length) return;
      const rect = this.renderer.domElement.getBoundingClientRect();
      const mouse = new THREE.Vector2(
        ((clientX - rect.left) / rect.width) * 2 - 1,
        -((clientY - rect.top) / rect.height) * 2 + 1
      );
      this.raycaster.setFromCamera(mouse, this.camera);
      const hits = this.raycaster.intersectObjects(this.interactiveTargets, false);
      if (!hits.length) return;

      // Prefer node hits over link hits when overlapping
      const nodeHit = hits.find((h) => h.object.userData.kind === "node");
      const hit = nodeHit || hits[0];
      const { kind, id } = hit.object.userData;
      if (kind === "node" && this.callbacks.onSelectNode) {
        this.callbacks.onSelectNode(id);
      } else if (kind === "link" && this.callbacks.onSelectLink) {
        this.callbacks.onSelectLink(id);
      }
    }

    _buildStaticEnvironment(nodes) {
      this.getHeight = createTerrainHeightFn(nodes);

      // 1. Terrain mesh with elevation-based natural vertex colors
      const terrainGeo = new THREE.PlaneGeometry(180, 110, 96, 60);
      terrainGeo.rotateX(-Math.PI / 2);
      const pos = terrainGeo.attributes.position;
      const colors = new Float32Array(pos.count * 3);

      const cSand = new THREE.Color(0x98765b);
      const cSage = new THREE.Color(0xa7bea5);
      const cMeadow = new THREE.Color(0x7ca17c);
      const cForest = new THREE.Color(0x245b45);
      const cHighland = new THREE.Color(0xb8ab95);
      const tmp = new THREE.Color();

      for (let i = 0; i < pos.count; i++) {
        const wx = pos.getX(i);
        const wz = pos.getZ(i);
        const wy = this.getHeight(wx, wz);
        pos.setY(i, wy);

        if (wy < 0.45) {
          tmp.copy(cSand);
        } else if (wy < 1.6) {
          tmp.copy(cSage).lerp(cMeadow, (wy - 0.45) / 1.15);
        } else if (wy < 3.4) {
          tmp.copy(cMeadow).lerp(cForest, (wy - 1.6) / 1.8);
        } else if (wy < 5.2) {
          tmp.copy(cForest).lerp(cHighland, (wy - 3.4) / 1.8);
        } else {
          tmp.copy(cHighland);
        }
        colors[i * 3] = tmp.r;
        colors[i * 3 + 1] = tmp.g;
        colors[i * 3 + 2] = tmp.b;
      }

      terrainGeo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
      terrainGeo.computeVertexNormals();

      const terrainMat = new THREE.MeshStandardMaterial({
        vertexColors: true,
        roughness: 0.92,
        metalness: 0.02,
      });
      const terrainMesh = new THREE.Mesh(terrainGeo, terrainMat);
      terrainMesh.receiveShadow = true;
      this.layers.terrain.add(terrainMesh);

      // Forest tree clusters on elevated green areas away from nodes/river
      const nodeCoords = nodes.map((n) => toWorld(n.x, n.y));
      const treeTrunkMat = new THREE.MeshStandardMaterial({ color: 0x6f533d, roughness: 0.9 });
      const treeCrownMatA = new THREE.MeshStandardMaterial({ color: 0x245b45, roughness: 0.85 });
      const treeCrownMatB = new THREE.MeshStandardMaterial({ color: 0x357458, roughness: 0.85 });

      const trunkGeo = new THREE.CylinderGeometry(0.18, 0.24, 1.0, 6);
      const crownGeo = new THREE.ConeGeometry(0.95, 2.5, 7);

      let seed = 42;
      const rand = () => {
        seed = (seed * 1664525 + 1013904223) % 4294967296;
        return seed / 4294967296;
      };

      for (let i = 0; i < 120; i++) {
        const wx = (rand() - 0.5) * 144;
        const wz = (rand() - 0.5) * 76;
        const wy = this.getHeight(wx, wz);
        if (wy < 1.35 || minRiverDistSq(wx, wz) < 30) continue;
        if (nodeCoords.some((p) => (p.wx - wx) ** 2 + (p.wz - wz) ** 2 < 36)) continue;

        const tree = new THREE.Group();
        const scale = 0.75 + rand() * 0.65;
        const trunk = new THREE.Mesh(trunkGeo, treeTrunkMat);
        trunk.position.y = 0.5;
        trunk.castShadow = true;
        const crown = new THREE.Mesh(crownGeo, i % 2 === 0 ? treeCrownMatA : treeCrownMatB);
        crown.position.y = 2.0;
        crown.castShadow = true;
        tree.add(trunk, crown);
        tree.position.set(wx, wy, wz);
        tree.scale.setScalar(scale);
        this.layers.terrain.add(tree);
      }

      // 2. Water layer (river + northern valley pond)
      const riverPts = RIVER_CONTROL_POINTS.map(([rx, rz]) => new THREE.Vector3(rx, 0.35, rz));
      const riverCurve = new THREE.CatmullRomCurve3(riverPts);
      const riverGeo = new THREE.TubeGeometry(riverCurve, 80, 2.6, 8, false);
      riverGeo.scale(1, 0.14, 1);
      const waterMat = new THREE.MeshStandardMaterial({
        color: 0x258f91,
        roughness: 0.18,
        metalness: 0.12,
        transparent: true,
        opacity: 0.88,
      });
      const riverMesh = new THREE.Mesh(riverGeo, waterMat);
      riverMesh.position.y = 0.18;
      riverMesh.receiveShadow = true;
      this.layers.water.add(riverMesh);

      const pondGeo = new THREE.CircleGeometry(6.8, 28);
      pondGeo.rotateX(-Math.PI / 2);
      const pond = new THREE.Mesh(pondGeo, waterMat);
      pond.position.set(-34, 0.22, -26);
      this.layers.water.add(pond);

      // 3. Roads layer connecting settlements along terrain
      const roadPairs = [
        ["CC", "R1"],
        ["R1", "S1"],
        ["S1", "S2"],
        ["S2", "R2"],
        ["R1", "R2"],
        ["R2", "R3"],
        ["R3", "V2"],
        ["CC", "T1"],
        ["T1", "H"],
        ["T1", "V1"],
        ["V1", "R2"],
      ];
      const nodesById = Object.fromEntries(nodes.map((n) => [n.id, n]));
      const roadMat = new THREE.MeshStandardMaterial({ color: 0xc2b299, roughness: 0.95 });

      roadPairs.forEach(([aId, bId]) => {
        const a = nodesById[aId];
        const b = nodesById[bId];
        if (!a || !b) return;
        const pa = toWorld(a.x, a.y);
        const pb = toWorld(b.x, b.y);
        const pts = [];
        const steps = 16;
        for (let s = 0; s <= steps; s++) {
          const t = s / steps;
          const wx = pa.wx + (pb.wx - pa.wx) * t;
          const wz = pa.wz + (pb.wz - pa.wz) * t;
          const wy = Math.max(0.45, this.getHeight(wx, wz)) + 0.08;
          pts.push(new THREE.Vector3(wx, wy, wz));
        }
        const curve = new THREE.CatmullRomCurve3(pts);
        const roadGeo = new THREE.TubeGeometry(curve, 20, 0.42, 6, false);
        roadGeo.scale(1, 0.18, 1);
        const roadMesh = new THREE.Mesh(roadGeo, roadMat);
        roadMesh.receiveShadow = true;
        this.layers.roads.add(roadMesh);
      });

      // 4. Context Buildings around settlements
      const cottageBodyMat = new THREE.MeshStandardMaterial({ color: 0xe8ddc8, roughness: 0.85 });
      const roofMat = new THREE.MeshStandardMaterial({ color: 0x98765b, roughness: 0.85 });
      const shelterMat = new THREE.MeshStandardMaterial({ color: 0xd5e3dc, roughness: 0.8 });

      const addContextBuilding = (wx, wz, w, h, d, isTent = false) => {
        const wy = this.getHeight(wx, wz);
        const grp = new THREE.Group();
        const body = new THREE.Mesh(
          new THREE.BoxGeometry(w, h, d),
          isTent ? shelterMat : cottageBodyMat
        );
        body.position.y = h / 2;
        body.castShadow = true;
        body.receiveShadow = true;
        const roof = new THREE.Mesh(
          new THREE.ConeGeometry(Math.max(w, d) * 0.78, h * 0.75, 4),
          roofMat
        );
        roof.position.y = h + h * 0.36;
        roof.rotation.y = Math.PI / 4;
        roof.castShadow = true;
        grp.add(body, roof);
        grp.position.set(wx, wy, wz);
        this.layers.buildings.add(grp);
      };

      // Village 1 & Village 2 context cottages
      const v1 = toWorld(nodesById.V1.x, nodesById.V1.y);
      addContextBuilding(v1.wx - 2.6, v1.wz + 2.1, 1.4, 1.0, 1.4);
      addContextBuilding(v1.wx + 2.5, v1.wz + 1.8, 1.3, 0.9, 1.2);
      const v2 = toWorld(nodesById.V2.x, nodesById.V2.y);
      addContextBuilding(v2.wx - 2.5, v2.wz - 2.2, 1.5, 1.0, 1.3);
      addContextBuilding(v2.wx + 2.4, v2.wz + 2.1, 1.3, 0.9, 1.3);
      // Shelter tents
      const s1 = toWorld(nodesById.S1.x, nodesById.S1.y);
      addContextBuilding(s1.wx - 2.4, s1.wz - 1.9, 1.5, 0.85, 1.2, true);
      const s2 = toWorld(nodesById.S2.x, nodesById.S2.y);
      addContextBuilding(s2.wx + 2.4, s2.wz - 1.8, 1.5, 0.85, 1.2, true);

      this.envBuilt = true;
    }

    _buildNodeMesh(node) {
      const { wx, wz } = toWorld(node.x, node.y);
      const wy = this.getHeight(wx, wz);

      const group = new THREE.Group();
      group.position.set(wx, wy, wz);

      const primaryMat = new THREE.MeshStandardMaterial({ color: 0x245b45, roughness: 0.55 });
      const sandMat = new THREE.MeshStandardMaterial({ color: 0xe8ddc8, roughness: 0.7 });
      const tealMat = new THREE.MeshStandardMaterial({ color: 0x258f91, roughness: 0.4 });
      const earthMat = new THREE.MeshStandardMaterial({ color: 0x98765b, roughness: 0.75 });
      const whiteMat = new THREE.MeshStandardMaterial({ color: 0xf4f6f1, roughness: 0.5 });
      const redMat = new THREE.MeshStandardMaterial({ color: 0xd9534f, roughness: 0.45 });

      let antennaTopY = 3.5;

      if (node.type === "command_center") {
        const base = new THREE.Mesh(new THREE.BoxGeometry(3.8, 1.8, 3.0), sandMat);
        base.position.y = 0.9;
        base.castShadow = true;
        const wing = new THREE.Mesh(new THREE.BoxGeometry(2.2, 2.5, 2.0), primaryMat);
        wing.position.set(0.6, 1.25, 0);
        wing.castShadow = true;
        const dish = new THREE.Mesh(new THREE.ConeGeometry(0.95, 0.8, 12), tealMat);
        dish.position.set(-0.9, 2.5, 0);
        dish.rotation.x = Math.PI * 0.7;
        const mast = new THREE.Mesh(new THREE.CylinderGeometry(0.1, 0.14, 2.6, 8), tealMat);
        mast.position.set(0.8, 3.6, 0);
        group.add(base, wing, dish, mast);
        antennaTopY = 4.9;
      } else if (node.type === "tower") {
        const basePad = new THREE.Mesh(new THREE.CylinderGeometry(1.4, 1.7, 0.4, 8), earthMat);
        basePad.position.y = 0.2;
        const mast = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.95, 6.2, 6), tealMat);
        mast.position.y = 3.3;
        mast.castShadow = true;
        const ring1 = new THREE.Mesh(new THREE.TorusGeometry(0.8, 0.09, 8, 18), whiteMat);
        ring1.rotation.x = Math.PI / 2;
        ring1.position.y = 4.8;
        const ring2 = new THREE.Mesh(new THREE.TorusGeometry(0.55, 0.08, 8, 18), whiteMat);
        ring2.rotation.x = Math.PI / 2;
        ring2.position.y = 5.8;
        group.add(basePad, mast, ring1, ring2);
        antennaTopY = 6.5;
      } else if (node.type === "relay") {
        const cabin = new THREE.Mesh(new THREE.BoxGeometry(1.8, 1.1, 1.6), earthMat);
        cabin.position.y = 0.55;
        cabin.castShadow = true;
        const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.11, 0.16, 3.2, 8), primaryMat);
        pole.position.y = 2.6;
        pole.castShadow = true;
        const solar = new THREE.Mesh(new THREE.BoxGeometry(1.4, 0.08, 0.9), tealMat);
        solar.position.set(-0.7, 1.3, 0);
        solar.rotation.z = 0.35;
        group.add(cabin, pole, solar);
        antennaTopY = 4.2;
      } else if (node.type === "hospital") {
        const main = new THREE.Mesh(new THREE.BoxGeometry(3.6, 2.2, 2.8), whiteMat);
        main.position.y = 1.1;
        main.castShadow = true;
        const crossA = new THREE.Mesh(new THREE.BoxGeometry(1.3, 0.16, 0.4), redMat);
        crossA.position.y = 2.28;
        const crossB = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.16, 1.3), redMat);
        crossB.position.y = 2.28;
        const antenna = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.1, 1.8, 6), tealMat);
        antenna.position.set(1.2, 3.0, -0.8);
        group.add(main, crossA, crossB, antenna);
        antennaTopY = 3.9;
      } else if (node.type === "shelter") {
        const dome = new THREE.Mesh(new THREE.CylinderGeometry(1.3, 1.6, 1.5, 6), sandMat);
        dome.position.y = 0.75;
        dome.castShadow = true;
        const roof = new THREE.Mesh(new THREE.ConeGeometry(1.7, 1.0, 6), tealMat);
        roof.position.y = 2.0;
        roof.castShadow = true;
        const mast = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.1, 1.6, 6), primaryMat);
        mast.position.y = 3.0;
        group.add(dome, roof, mast);
        antennaTopY = 3.8;
      } else {
        // village
        const h1 = new THREE.Mesh(new THREE.BoxGeometry(1.4, 1.1, 1.4), sandMat);
        h1.position.set(-0.8, 0.55, 0);
        h1.castShadow = true;
        const r1 = new THREE.Mesh(new THREE.ConeGeometry(1.15, 0.85, 4), earthMat);
        r1.position.set(-0.8, 1.5, 0);
        r1.rotation.y = Math.PI / 4;
        const h2 = new THREE.Mesh(new THREE.BoxGeometry(1.2, 0.95, 1.2), sandMat);
        h2.position.set(0.8, 0.48, 0.5);
        h2.castShadow = true;
        const r2 = new THREE.Mesh(new THREE.ConeGeometry(1.0, 0.75, 4), earthMat);
        r2.position.set(0.8, 1.3, 0.5);
        r2.rotation.y = Math.PI / 4;
        const mast = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.1, 2.8, 6), primaryMat);
        mast.position.set(0.1, 1.4, -0.6);
        group.add(h1, r1, h2, r2, mast);
        antennaTopY = 2.9;
      }

      // Status Beacon Orb
      const beaconMat = new THREE.MeshStandardMaterial({
        color: 0x245b45,
        emissive: 0x1a4735,
        roughness: 0.3,
      });
      const beacon = new THREE.Mesh(new THREE.SphereGeometry(0.38, 12, 12), beaconMat);
      beacon.position.y = antennaTopY + 0.35;
      group.add(beacon);

      // Ground Status Ring
      const ringGeo = new THREE.RingGeometry(2.1, 2.55, 28);
      ringGeo.rotateX(-Math.PI / 2);
      const ringMat = new THREE.MeshBasicMaterial({
        color: 0x245b45,
        side: THREE.DoubleSide,
      });
      const statusRing = new THREE.Mesh(ringGeo, ringMat);
      statusRing.position.y = 0.12;
      group.add(statusRing);

      // Sprite label
      const spriteMat = new THREE.SpriteMaterial({
        map: makeLabelTexture(`${node.id}\n${node.battery.toFixed(0)}%`),
        depthTest: false,
      });
      const sprite = new THREE.Sprite(spriteMat);
      sprite.scale.set(5.4, 1.8, 1);
      sprite.position.y = antennaTopY + 1.9;
      sprite.renderOrder = 10;
      group.add(sprite);

      // Invisible Raycast Hit Target
      const hitMesh = new THREE.Mesh(
        new THREE.CylinderGeometry(2.3, 2.3, antennaTopY + 1.5, 10),
        new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.0, depthWrite: false })
      );
      hitMesh.position.y = (antennaTopY + 1.5) / 2;
      hitMesh.userData = { kind: "node", id: node.id };
      group.add(hitMesh);

      this.layers.nodes.add(group);
      this.interactiveTargets.push(hitMesh);

      this.nodeViews.set(node.id, {
        group,
        beacon,
        statusRing,
        sprite,
        worldTop: new THREE.Vector3(wx, wy + antennaTopY + 0.35, wz),
        worldGround: new THREE.Vector3(wx, wy + 0.25, wz),
      });
    }

    _buildLinks(links) {
      while (this.layers.links.children.length) {
        this.layers.links.remove(this.layers.links.children[0]);
      }
      this.linkViews.clear();
      this.interactiveTargets = this.interactiveTargets.filter((t) => t.userData.kind === "node");

      links.forEach((link) => {
        const srcView = this.nodeViews.get(link.source);
        const dstView = this.nodeViews.get(link.target);
        if (!srcView || !dstView) return;

        const p0 = srcView.worldTop;
        const p2 = dstView.worldTop;
        const mid = new THREE.Vector3().addVectors(p0, p2).multiplyScalar(0.5);
        mid.y += Math.min(6.5, p0.distanceTo(p2) * 0.14);

        const curve = new THREE.QuadraticBezierCurve3(p0, mid, p2);
        const tubeGeo = new THREE.TubeGeometry(curve, 24, 0.24, 8, false);
        const tubeMat = new THREE.MeshStandardMaterial({
          color: 0x258f91,
          roughness: 0.4,
          transparent: true,
          opacity: 0.92,
        });
        const tubeMesh = new THREE.Mesh(tubeGeo, tubeMat);

        const hitGeo = new THREE.TubeGeometry(curve, 14, 0.95, 6, false);
        const hitMesh = new THREE.Mesh(
          hitGeo,
          new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.0, depthWrite: false })
        );
        hitMesh.userData = { kind: "link", id: link.id };

        this.layers.links.add(tubeMesh, hitMesh);
        this.interactiveTargets.push(hitMesh);

        this.linkViews.set(link.id, {
          curve,
          tubeMesh,
          tubeMat,
        });
      });
    }

    _updateVisualStates(network) {
      const disconnectedSet = new Set(network.connectivity?.disconnected_nodes || []);
      const routeNodeSet = new Set(this.highlightedPath || []);
      const routeLinkSet = new Set(this.highlightedLinks || []);
      const nodeBuffers = network.node_buffers || {};

      // Update nodes
      network.nodes.forEach((node) => {
        const view = this.nodeViews.get(node.id);
        if (!view) return;

        const isOffline = !node.active || node.battery <= 0;
        const isDisconnected = disconnectedSet.has(node.id);
        const isOnRoute = routeNodeSet.has(node.id);
        const bufCount = nodeBuffers[node.id]?.count || 0;

        let colorHex = 0x245b45;
        let bgCss = "rgba(244, 246, 241, 0.94)";
        let borderCss = "#245B45";
        let tag = "";

        if (node.battery <= 30 && !isOffline) {
          colorHex = 0xe6a23c;
          borderCss = "#E6A23C";
        }
        if (bufCount > 0 && !isOffline) {
          colorHex = 0xe6a23c;
          bgCss = "rgba(253, 243, 223, 0.96)";
          borderCss = "#E6A23C";
          tag = ` [BUF:${bufCount}]`;
        }
        if (isDisconnected && !isOffline) {
          colorHex = 0xd9534f;
          bgCss = "rgba(253, 238, 237, 0.96)";
          borderCss = "#D9534F";
          tag = bufCount > 0 ? ` [ISO|BUF:${bufCount}]` : " [ISOLATED]";
        }
        if (isOffline) {
          colorHex = node.active ? 0xd9534f : 0x7a8680;
          bgCss = "rgba(236, 239, 236, 0.94)";
          borderCss = node.active ? "#D9534F" : "#7A8680";
          tag = node.active ? " [0% BAT]" : " [OFFLINE]";
        }
        if (isOnRoute && !isOffline && bufCount === 0) {
          colorHex = 0x258f91;
          borderCss = "#258F91";
        }

        view.beacon.material.color.setHex(colorHex);
        view.beacon.material.emissive.setHex(isOffline ? 0x222222 : colorHex);
        view.beacon.material.emissiveIntensity = isOffline ? 0.2 : 0.45;
        view.statusRing.material.color.setHex(isOnRoute ? 0x75b9d5 : colorHex);

        const nextText = `${node.id}${tag}\n${node.battery.toFixed(0)}% BAT`;
        if (view.lastLabel !== nextText) {
          if (view.sprite.material.map) view.sprite.material.map.dispose();
          view.sprite.material.map = makeLabelTexture(nextText, bgCss, borderCss);
          view.sprite.material.needsUpdate = true;
          view.lastLabel = nextText;
        }
      });

      // Update links
      network.links.forEach((link) => {
        const view = this.linkViews.get(link.id);
        if (!view) return;

        const isRoute = routeLinkSet.has(link.id);
        const isDisabled = !link.active;
        const isUnusable = !link.usable;
        const isCongested = link.usable && link.congestion >= 0.4;

        let colorHex = 0x258f91;
        let opacity = 0.88;
        let scaleThickness = 1.0;

        if (isDisabled) {
          colorHex = 0x7a8680;
          opacity = 0.35;
          scaleThickness = 0.65;
        } else if (isUnusable) {
          colorHex = 0xd9534f;
          opacity = 0.45;
          scaleThickness = 0.7;
        } else if (isCongested) {
          colorHex = 0xe6a23c;
          opacity = 0.95;
          scaleThickness = 1.3;
        }

        if (isRoute) {
          colorHex = 0x2b8cbe;
          opacity = 1.0;
          scaleThickness = 1.75;
        }

        view.tubeMat.color.setHex(colorHex);
        view.tubeMat.opacity = opacity;
        view.tubeMesh.scale.set(1, 1, 1);
        if (scaleThickness !== 1.0) {
          // Subtle visual emphasis without moving endpoints
          view.tubeMat.emissive.setHex(isRoute ? 0x1d6fa5 : 0x000000);
          view.tubeMat.emissiveIntensity = isRoute ? 0.45 : 0;
        } else {
          view.tubeMat.emissive.setHex(0x000000);
          view.tubeMat.emissiveIntensity = 0;
        }
      });

      // Update Disaster Overlays
      this._updateDisasters(network);
    }

    _updateDisasters(network) {
      while (this.layers.disasters.children.length) {
        this.layers.disasters.remove(this.layers.disasters.children[0]);
      }

      const nodesById = Object.fromEntries(network.nodes.map((n) => [n.id, n]));
      const t1 = nodesById.T1;
      const t1Down = t1 && !t1.active;

      // Flood overlay around T1 basin when tower_flooded or T1 offline
      if (network.scenario === "tower_flooded" || t1Down) {
        const t1Pos = toWorld(t1.x, t1.y);
        const floodGeo = new THREE.CircleGeometry(14, 36);
        floodGeo.rotateX(-Math.PI / 2);
        const floodMat = new THREE.MeshStandardMaterial({
          color: 0x258f91,
          transparent: true,
          opacity: 0.52,
          roughness: 0.15,
        });
        const floodMesh = new THREE.Mesh(floodGeo, floodMat);
        floodMesh.position.set(t1Pos.wx, 1.05, t1Pos.wz);
        this.layers.disasters.add(floodMesh);

        const warnRingGeo = new THREE.RingGeometry(13.4, 14.3, 36);
        warnRingGeo.rotateX(-Math.PI / 2);
        const warnRing = new THREE.Mesh(
          warnRingGeo,
          new THREE.MeshBasicMaterial({ color: 0xe6a23c, side: THREE.DoubleSide })
        );
        warnRing.position.set(t1Pos.wx, 1.12, t1Pos.wz);
        this.layers.disasters.add(warnRing);
      }

      // Disconnected sector highlight rings
      const disconnected = network.connectivity?.disconnected_nodes || [];
      disconnected.forEach((nid) => {
        const view = this.nodeViews.get(nid);
        if (!view) return;
        const zoneGeo = new THREE.RingGeometry(3.4, 4.1, 32);
        zoneGeo.rotateX(-Math.PI / 2);
        const zone = new THREE.Mesh(
          zoneGeo,
          new THREE.MeshBasicMaterial({ color: 0xd9534f, side: THREE.DoubleSide })
        );
        zone.position.copy(view.worldGround);
        zone.position.y += 0.08;
        this.layers.disasters.add(zone);
      });
    }

    _rebuildPacketVisualization() {
      while (this.layers.packets.children.length) {
        this.layers.packets.remove(this.layers.packets.children[0]);
      }
      this.packetOrb = null;
      this.packetCurves = [];
      this.pendingRing = null;

      if (this.activePacketMsg && this.activePacketMsg.path && this.activePacketMsg.path.length >= 2) {
        const path = this.activePacketMsg.path;
        for (let i = 0; i < path.length - 1; i++) {
          const u = path[i];
          const v = path[i + 1];
          const linkView =
            this.linkViews.get(`${u}-${v}`) || this.linkViews.get(`${v}-${u}`);
          if (!linkView) continue;

          // Match direction u -> v
          const srcPos = this.nodeViews.get(u)?.worldTop;
          const p0 = linkView.curve.getPoint(0);
          const reversed = srcPos && p0.distanceTo(srcPos) > 1.0;
          this.packetCurves.push({ curve: linkView.curve, reversed });
        }

        if (this.packetCurves.length > 0) {
          const color =
            this.activePacketMsg.priority === "Critical"
              ? 0xd9534f
              : this.activePacketMsg.priority === "High"
              ? 0xe6a23c
              : 0x75b9d5;
          const orb = new THREE.Mesh(
            new THREE.SphereGeometry(0.62, 16, 16),
            new THREE.MeshStandardMaterial({
              color,
              emissive: color,
              emissiveIntensity: 0.7,
              roughness: 0.2,
            })
          );
          this.layers.packets.add(orb);
          this.packetOrb = orb;
          this.packetProgress = 0;
        }
      } else if (this.queuedVisualMsg) {
        const holderId = this.queuedVisualMsg.current_node || this.queuedVisualMsg.source;
        const holderView = this.nodeViews.get(holderId);
        if (holderView) {
          const ringGeo = new THREE.RingGeometry(2.6, 3.1, 24);
          ringGeo.rotateX(-Math.PI / 2);
          const ring = new THREE.Mesh(
            ringGeo,
            new THREE.MeshBasicMaterial({
              color: 0xe6a23c,
              side: THREE.DoubleSide,
              transparent: true,
              opacity: 0.9,
            })
          );
          ring.position.copy(holderView.worldGround);
          ring.position.y += 0.2;
          this.layers.packets.add(ring);
          this.pendingRing = ring;
        }
      }
    }

    _updateAnimations(dt) {
      if (this.packetOrb && this.packetCurves.length > 0) {
        this.packetProgress = (this.packetProgress + dt * 0.45) % this.packetCurves.length;
        const segIdx = Math.floor(this.packetProgress);
        const localT = this.packetProgress - segIdx;
        const seg = this.packetCurves[segIdx];
        const t = seg.reversed ? 1 - localT : localT;
        const pt = seg.curve.getPoint(t);
        this.packetOrb.position.copy(pt);
      }
      if (this.pendingRing) {
        const pulse = 1 + 0.14 * Math.sin(performance.now() * 0.005);
        this.pendingRing.scale.set(pulse, 1, pulse);
      }
    }

    /* ---------------- PUBLIC API ---------------- */
    updateNetwork(network) {
      this.network = network;
      if (this.isFallback2D) {
        this._drawFallback2D();
        return;
      }
      if (!this.envBuilt) {
        this._buildStaticEnvironment(network.nodes);
        network.nodes.forEach((n) => this._buildNodeMesh(n));
        this._buildLinks(network.links);
      }
      this._updateVisualStates(network);
    }

    visualizeMessage(msg) {
      if (!msg) return;
      if (msg.status === "DELIVERED" && Array.isArray(msg.path) && msg.path.length >= 2) {
        this.highlightedPath = msg.path.slice();
        this.highlightedLinks = (msg.links_used || []).slice();
        this.activePacketMsg = msg;
        this.queuedVisualMsg = null;
      } else {
        this.highlightedPath = Array.isArray(msg.path) ? msg.path.slice() : [];
        this.highlightedLinks = Array.isArray(msg.links_used) ? msg.links_used.slice() : [];
        this.activePacketMsg = null;
        this.queuedVisualMsg = msg.status === "QUEUED" || msg.status === "FORWARDING" ? msg : null;
      }
      if (this.network) {
        if (this.isFallback2D) {
          this._drawFallback2D();
        } else {
          this._updateVisualStates(this.network);
          this._rebuildPacketVisualization();
        }
      }
    }

    clearRouteHighlight() {
      this.highlightedPath = [];
      this.highlightedLinks = [];
      this.activePacketMsg = null;
      this.queuedVisualMsg = null;
      if (this.network) {
        if (this.isFallback2D) {
          this._drawFallback2D();
        } else {
          this._updateVisualStates(this.network);
          this._rebuildPacketVisualization();
        }
      }
    }

    setLayerVisible(name, visible) {
      this.layerVisibility[name] = visible;
      if (!this.isFallback2D && this.layers && this.layers[name]) {
        this.layers[name].visible = visible;
      } else if (this.isFallback2D) {
        this._drawFallback2D();
      }
    }

    resetCamera() {
      if (this.isFallback2D) return;
      this.camera.position.copy(this.defaultCamPos);
      this.controls.target.copy(this.defaultTarget);
      this.controls.update();
    }

    setTopDownView() {
      if (this.isFallback2D) return;
      this.camera.position.set(0, 96, 12);
      this.controls.target.set(0, 0, 0);
      this.controls.update();
    }

    resize() {
      if (this.isFallback2D) {
        this._drawFallback2D();
        return;
      }
      const w = this.container.clientWidth;
      const h = this.container.clientHeight;
      if (!w || !h) return;
      this.camera.aspect = w / h;
      this.camera.updateProjectionMatrix();
      this.renderer.setSize(w, h);
    }

    destroy() {
      if (this._animFrame) cancelAnimationFrame(this._animFrame);
      if (!this.isFallback2D && this.renderer) {
        this.renderer.domElement.removeEventListener("pointerdown", this._onPointerDown);
        this.renderer.domElement.removeEventListener("pointerup", this._onPointerUp);
        window.removeEventListener("resize", this._onResize);
        this.renderer.dispose();
      }
    }

    /* ---------------- 2D CANVAS WEBGL FALLBACK ---------------- */
    _initFallback2D() {
      this.container.innerHTML = "";
      const note = document.createElement("div");
      note.style.cssText =
        "position:absolute;top:10px;left:10px;background:rgba(244,246,241,0.92);padding:5px 10px;border-radius:5px;font-size:12px;border:1px solid #A7BEA5;color:#245B45;z-index:2;";
      note.textContent = "2D Geographical Fallback Mode (WebGL unavailable)";

      this.fallbackCanvas = document.createElement("canvas");
      this.fallbackCanvas.style.cssText = "width:100%;height:100%;display:block;";
      this.container.appendChild(note);
      this.container.appendChild(this.fallbackCanvas);

      this.fallbackCanvas.addEventListener("click", (e) => {
        if (!this.network) return;
        const rect = this.fallbackCanvas.getBoundingClientRect();
        const cx = e.clientX - rect.left;
        const cy = e.clientY - rect.top;
        const mapPt = (n) => ({
          x: ((n.x - 100) / 1750) * rect.width,
          y: ((n.y - 100) / 760) * rect.height,
        });
        for (const node of this.network.nodes) {
          const p = mapPt(node);
          if (Math.hypot(cx - p.x, cy - p.y) <= 18) {
            if (this.callbacks.onSelectNode) this.callbacks.onSelectNode(node.id);
            return;
          }
        }
        const nodesById = Object.fromEntries(this.network.nodes.map((n) => [n.id, n]));
        for (const link of this.network.links) {
          const a = mapPt(nodesById[link.source]);
          const b = mapPt(nodesById[link.target]);
          const d = Math.sqrt(distToSegmentSq(cx, cy, a.x, a.y, b.x, b.y));
          if (d <= 10) {
            if (this.callbacks.onSelectLink) this.callbacks.onSelectLink(link.id);
            return;
          }
        }
      });
    }

    _drawFallback2D() {
      if (!this.fallbackCanvas || !this.network) return;
      const w = this.container.clientWidth || 800;
      const h = this.container.clientHeight || 500;
      this.fallbackCanvas.width = w;
      this.fallbackCanvas.height = h;
      const ctx = this.fallbackCanvas.getContext("2d");

      ctx.fillStyle = "#DCE8DB";
      ctx.fillRect(0, 0, w, h);

      const mapX = (x) => ((x - 100) / 1750) * w;
      const mapY = (y) => ((y - 100) / 760) * h;

      if (this.layerVisibility.water) {
        ctx.strokeStyle = "#258F91";
        ctx.lineWidth = 14;
        ctx.beginPath();
        ctx.moveTo(0, h * 0.25);
        ctx.bezierCurveTo(w * 0.3, h * 0.08, w * 0.65, h * 0.32, w, h * 0.18);
        ctx.stroke();
      }

      const nodesById = Object.fromEntries(this.network.nodes.map((n) => [n.id, n]));
      const routeLinkSet = new Set(this.highlightedLinks || []);
      const disconnectedSet = new Set(this.network.connectivity?.disconnected_nodes || []);

      if (this.layerVisibility.links) {
        this.network.links.forEach((link) => {
          const a = nodesById[link.source];
          const b = nodesById[link.target];
          ctx.save();
          ctx.beginPath();
          ctx.moveTo(mapX(a.x), mapY(a.y));
          ctx.lineTo(mapX(b.x), mapY(b.y));
          if (routeLinkSet.has(link.id)) {
            ctx.strokeStyle = "#2B8CBE";
            ctx.lineWidth = 5;
          } else if (!link.active) {
            ctx.setLineDash([6, 5]);
            ctx.strokeStyle = "#7A8680";
            ctx.lineWidth = 2;
          } else if (!link.usable) {
            ctx.setLineDash([6, 5]);
            ctx.strokeStyle = "#D9534F";
            ctx.lineWidth = 2.5;
          } else if (link.congestion >= 0.4) {
            ctx.strokeStyle = "#E6A23C";
            ctx.lineWidth = 3.5;
          } else {
            ctx.strokeStyle = "#258F91";
            ctx.lineWidth = 2.5;
          }
          ctx.stroke();
          ctx.restore();
        });
      }

      if (this.layerVisibility.nodes) {
        const nodeBuffers = this.network.node_buffers || {};
        this.network.nodes.forEach((node) => {
          const px = mapX(node.x);
          const py = mapY(node.y);
          const isOffline = !node.active || node.battery <= 0;
          const isDisc = disconnectedSet.has(node.id);
          const bufCount = nodeBuffers[node.id]?.count || 0;
          ctx.beginPath();
          ctx.arc(px, py, 13, 0, Math.PI * 2);
          ctx.fillStyle = isOffline
            ? "#7A8680"
            : isDisc
            ? "#D9534F"
            : bufCount > 0
            ? "#E6A23C"
            : "#245B45";
          ctx.fill();
          ctx.lineWidth = 2.5;
          ctx.strokeStyle = "#F4F6F1";
          ctx.stroke();

          ctx.fillStyle = "#1B2A22";
          ctx.font = "bold 11px sans-serif";
          ctx.textAlign = "center";
          const bufTag = bufCount > 0 ? ` [BUF:${bufCount}]` : "";
          ctx.fillText(`${node.id} (${Math.round(node.battery)}%)${bufTag}`, px, py - 18);
        });
      }
    }
  }

  global.EmergencyTwin3D = EmergencyTwin3D;
})(window);
