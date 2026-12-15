// Zeus (Trident) controller for battle.training Armor s3.
// Own design: BFS waypoint navigation (no building-hugging), squad focus-fire on the
// weakest visible contact, halt-to-fire for zero move dispersion, range-band kiting,
// split objective assignment, low-HP retreat, target leading.
const FP = 65536, FULL = 4096;
let rules, map, side, passGrid, W, H;
const paths = {}; // unitId -> {pts:[[x,y]...], i, goalKey, at}

function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) { return Math.round(Math.atan2(by - ay, bx - ax) / (2 * Math.PI) * FULL) & (FULL - 1); }
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function tilePass(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= W || ty >= H) return false;
  return passGrid[ty * W + tx] === 1;
}
// BFS from goal tile; returns waypoint list (tile centres, FP) from start to goal.
function bfs(sx, sy, gx, gy) {
  const s = sy * W + sx, g = gy * W + gx;
  if (s === g) return [[gx * FP + FP / 2, gy * FP + FP / 2]];
  const prev = new Int32Array(W * H).fill(-2);
  const q = new Int32Array(W * H); let qh = 0, qt = 0;
  // BFS outward from goal so one search serves the unit; stop when start reached.
  prev[g] = -1; q[qt++] = g;
  while (qh < qt) {
    const cur = q[qh++];
    if (cur === s) break;
    const cx = cur % W, cy = (cur / W) | 0;
    const nb = [cur - 1, cur + 1, cur - W, cur + W];
    for (let k = 0; k < 4; k++) {
      const n = nb[k];
      if (n < 0 || n >= W * H || prev[n] !== -2) continue;
      const nx = n % W, ny = (n / W) | 0;
      if (Math.abs(nx - cx) + Math.abs(ny - cy) !== 1) continue;
      if (!tilePass(nx, ny) && n !== s) continue;
      prev[n] = cur; q[qt++] = n;
    }
  }
  if (prev[s] === -2) return null;
  const pts = []; let cur = s, guard = 0;
  while (cur !== -1 && guard++ < 2000) {
    pts.push([(cur % W) * FP + FP / 2, ((cur / W) | 0) * FP + FP / 2]);
    cur = prev[cur];
  }
  // thin: keep every 3rd point plus last
  return pts;
}
function nearestPassable(tx, ty) {
  if (tilePass(tx, ty)) return [tx, ty];
  for (let r = 1; r < 12; r++)
    for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++)
      if (tilePass(tx + dx, ty + dy)) return [tx + dx, ty + dy];
  return [tx, ty];
}

globalThis.controller = {
  draft(h) {
    const d = h.draft; if (!d) return undefined;
    const pick = ["mbt", "mbt", "scout", "scout"];
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && pick.every(k => d.roster.includes(k)) ? pick : undefined;
  },
  hello(h) {
    rules = h.rules; map = h.map; side = h.side; W = map.width; H = map.height;
    passGrid = new Uint8Array(W * H);
    for (let i = 0; i < W * H; i++)
      passGrid[i] = (rules.terrainSpeed[map.terrain[i]] ?? 0) > 0 ? 1 : 0;
  },
  tick(o) {
    const units = [];
    const alive = o.units.filter(u => u.alive);
    // squad focus target: weakest contact (hpFrac), tie-break nearest to squad centroid
    let focus = null;
    for (const c of o.contacts) {
      if (!focus || c.hpFrac < focus.hpFrac - 4096) focus = c;
    }
    // objective assignment: sort by weight desc; unit index picks objective round-robin weighted
    const objs = (o.objectives || []).slice().sort((a, b) => b.weight - a.weight);
    let idx = 0;
    for (const u of alive) {
      const spec = rules.units[u.kind];
      const order = { id: u.id };
      const myIdx = idx++;
      // target: focus if in/near range, else nearest contact
      let target = null, td = Infinity;
      for (const c of o.contacts) {
        const d = dist(u.x, u.y, c.x, c.y);
        const score = d - (c === focus ? FP * 8 : 0);
        if (score < td) { td = score; target = c; }
      }
      const realTd = target ? dist(u.x, u.y, target.x, target.y) : Infinity;
      const gun = spec.gun;
      const inRange = target && gun.mode === "direct" && realTd <= gun.maxRange * 0.95;
      const lowHp = u.hp < u.maxHp * 0.3;

      // --- movement goal ---
      let goal = null;
      if (lowHp && target && realTd < FP * 16) {
        goal = [u.x * 2 - target.x, u.y * 2 - target.y]; // retreat
      } else if (target && gun.mode === "direct" && realTd < gun.maxRange * 0.45 && u.kind !== "scout") {
        goal = null; // hold position, halted = accurate; enemy already close
      } else if (inRange && u.reload <= 10) {
        goal = null; // halt to fire accurately
      } else if (target && realTd < FP * 34) {
        // close to 70% of gun range from target
        const want = gun.maxRange * 0.7;
        if (realTd > want) goal = [target.x, target.y];
      }
      if (!goal && !inRange) {
        // objectives: heaviest first; scouts take flank (last), mbts centre/heaviest
        let ob = null;
        if (objs.length) {
          if (u.kind === "scout") ob = objs[objs.length - 1];
          else ob = objs[Math.min(myIdx % 2, objs.length - 1)];
          if (ob.owner === side && ob.state === "held" && objs.length > 1)
            ob = objs.find(x => !(x.owner === side && x.state === "held")) || ob;
        }
        goal = ob ? [ob.x, ob.y] : [W / 2 * FP, H / 2 * FP];
        // if already on held objective and no enemy near, stay
        if (ob && dist(u.x, u.y, ob.x, ob.y) < (ob.radius || FP * 4) * 0.7 &&
            ob.owner === side && !target) goal = null;
      }
      if (goal && o.canMove) {
        const gx = Math.floor(goal[0] / FP), gy = Math.floor(goal[1] / FP);
        const key = gx + "," + gy;
        let p = paths[u.id];
        const stale = !p || p.goalKey !== key || o.tick - p.at > 240;
        // stagger replans: only one BFS per tick across squad
        if (stale && (o.tick + myIdx) % Math.max(1, alive.length) === 0) {
          const [ngx, ngy] = nearestPassable(gx, gy);
          const pts = bfs(Math.floor(u.x / FP), Math.floor(u.y / FP), ngx, ngy);
          if (pts) { p = paths[u.id] = { pts, i: 0, goalKey: key, at: o.tick }; }
        }
        let wp = goal;
        if (p && p.goalKey === key) {
          while (p.i < p.pts.length - 1 && dist(u.x, u.y, p.pts[p.i][0], p.pts[p.i][1]) < FP * 1.1) p.i++;
          wp = p.pts[p.i];
        }
        const want = angleTo(u.x, u.y, wp[0], wp[1]);
        const d = angDiff(u.heading, want);
        order.steer = Math.max(-FP, Math.min(FP, Math.round(d / Math.max(1, spec.turnRate) * FP)));
        order.throttle = Math.abs(d) > 700 ? Math.round(FP * 0.15) : Math.abs(d) > 300 ? Math.round(FP * 0.55) : FP;
        if (u.blocked) { order.throttle = -FP; order.steer = (myIdx % 2 ? FP : -FP); delete paths[u.id]; }
      } else {
        order.throttle = 0;
      }
      // --- weapons: lead the target ---
      if (target && gun.mode === "direct") {
        const shell = gun.shellSpeed || FP * 3;
        const tof = realTd / shell; // ticks
        const rad = target.heading / FULL * 2 * Math.PI;
        const lx = Math.round(target.x + Math.cos(rad) * target.speed * tof);
        const ly = Math.round(target.y + Math.sin(rad) * target.speed * tof);
        order.aimAt = [lx, ly];
        const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, lx, ly))) <= Math.max(gun.aimTolerance, 20);
        // friendly-fire lane check: no friendly hull within 1.2 tiles of shot line (beyond 2 tiles out)
        let laneClear = true;
        if (rules.friendlyFire) {
          for (const f of alive) {
            if (f.id === u.id) continue;
            const vx = lx - u.x, vy = ly - u.y, L2 = vx * vx + vy * vy;
            if (!L2) continue;
            let t = ((f.x - u.x) * vx + (f.y - u.y) * vy) / L2;
            if (t < 0.08 || t > 1) continue;
            const px = u.x + vx * t, py = u.y + vy * t;
            if (dist(f.x, f.y, px, py) < FP * 1.3) { laneClear = false; break; }
          }
        }
        if (u.reload === 0 && aimed && realTd <= gun.maxRange && laneClear &&
            (u.ammo === -1 || u.ammo > 0))
          order.fire = true;
      } else if (target && spec.secondary && u.reload2 === 0 && realTd <= spec.secondary.maxRange) {
        order.fire = true;
      }
      units.push(order);
    }
    return { units };
  },
};
