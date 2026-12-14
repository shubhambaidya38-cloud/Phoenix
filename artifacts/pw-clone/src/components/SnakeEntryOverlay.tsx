import { useEffect, useRef, useState } from "react";

export type SnakeOverlayPhase = "hidden" | "active" | "zoom-out";

interface SnakeEntryOverlayProps {
  phase: SnakeOverlayPhase;
  dotsText: string;
}

export function SnakeEntryOverlay({ phase, dotsText }: SnakeEntryOverlayProps) {
  const overlayRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [score, setScore] = useState(0);
  const [round, setRound] = useState(1);
  const [redCountdown, setRedCountdown] = useState<string | null>(null);

  useEffect(() => {
    const isRunning = phase === "active";
    if (!isRunning && phase !== "zoom-out") return;

    const overlay = overlayRef.current;
    const canvas = canvasRef.current;
    if (!overlay || !canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const CELL = 22;
    const BASE_STEP_MS = 152;

    let cols = 20;
    let rows = 14;
    let snake: Array<{ x: number; y: number }> = [];
    let dir = { x: 1, y: 0 };
    let nextDir = { x: 1, y: 0 };
    let blueBall = { x: 10, y: 7 };
    let bigRedBall: { x: number; y: number; spawnedAt: number } | null = null;
    let blueEatenCount = 0;
    let currentScore = 0;
    let floatingPopups: Array<{ x: number; y: number; text: string; color: string; born: number }> = [];
    let rafId = 0;
    let lastMoveTime = 0;
    let roundStartTime = 0;
    let currentSmoothMultiplier = 1.0;
    let touchStart: { x: number; y: number } | null = null;

    function resizeCanvas() {
      if (!overlay || !canvas) return;
      const rect = overlay.getBoundingClientRect();
      const w = Math.max(240, rect.width || window.innerWidth);
      const h = Math.max(180, rect.height || window.innerHeight);
      canvas.width = w;
      canvas.height = h;
      cols = Math.max(12, Math.floor(w / CELL));
      rows = Math.max(10, Math.floor(h / CELL));
    }

    function isOccupied(x: number, y: number) {
      if (snake.some((s) => s.x === x && s.y === y)) return true;
      if (blueBall && blueBall.x === x && blueBall.y === y) return true;
      if (bigRedBall && bigRedBall.x === x && bigRedBall.y === y) return true;
      return false;
    }

    function randomFreeCell() {
      for (let attempt = 0; attempt < 250; attempt++) {
        const x = 1 + Math.floor(Math.random() * Math.max(1, cols - 2));
        const y = 2 + Math.floor(Math.random() * Math.max(1, rows - 4));
        if (!isOccupied(x, y)) return { x, y };
      }
      return { x: Math.floor(cols / 2), y: Math.floor(rows / 2) };
    }

    function spawnBlueBall() {
      blueBall = randomFreeCell();
    }

    function spawnBigRedBall() {
      const pos = randomFreeCell();
      bigRedBall = {
        x: pos.x,
        y: pos.y,
        spawnedAt: performance.now(),
      };
      setRedCountdown("5.0s");
    }

    function clearBigRedBall() {
      bigRedBall = null;
      setRedCountdown(null);
    }

    function getTargetSpeedMultiplier(elapsedSec: number) {
      if (elapsedSec <= 0) return 0.92;
      if (elapsedSec < 5.0) {
        const p = elapsedSec / 5.0;
        return 0.92 + 0.23 * (p * p * (3 - 2 * p));
      }
      return 1.15 * Math.pow(1.45, Math.log2(elapsedSec / 5.0));
    }

    function updateHud() {
      setScore(currentScore);
      setRound((blueEatenCount % 5) + 1);
    }

    function resetRoundAndScore(now: number) {
      const startX = Math.max(4, Math.floor(cols / 3));
      const startY = Math.max(3, Math.floor(rows / 2));
      snake = [
        { x: startX, y: startY },
        { x: startX - 1, y: startY },
        { x: startX - 2, y: startY },
        { x: startX - 3, y: startY },
      ];
      dir = { x: 1, y: 0 };
      nextDir = { x: 1, y: 0 };
      currentScore = 0;
      blueEatenCount = 0;
      floatingPopups = [];
      roundStartTime = now;
      currentSmoothMultiplier = 1.0;
      clearBigRedBall();
      spawnBlueBall();
      updateHud();
    }

    function addPopup(gx: number, gy: number, text: string, color: string) {
      floatingPopups.push({
        x: gx * CELL + CELL / 2,
        y: gy * CELL,
        text,
        color,
        born: performance.now(),
      });
    }

    function calcBigRedPoints(elapsedSec: number) {
      if (elapsedSec <= 2.0) return 5;
      if (elapsedSec <= 3.0) return 4;
      if (elapsedSec <= 4.0) return 3;
      if (elapsedSec <= 5.0) return 2;
      return 0;
    }

    function stepGame(now: number) {
      dir = nextDir;
      const head = snake[0];
      let nx = head.x + dir.x;
      let ny = head.y + dir.y;

      if (nx < 0) nx = cols - 1;
      else if (nx >= cols) nx = 0;
      if (ny < 0) ny = rows - 1;
      else if (ny >= rows) ny = 0;

      if (snake.some((seg) => seg.x === nx && seg.y === ny)) {
        resetRoundAndScore(now);
        return;
      }

      const newHead = { x: nx, y: ny };
      snake.unshift(newHead);

      let ateSomething = false;

      if (blueBall && nx === blueBall.x && ny === blueBall.y) {
        ateSomething = true;
        currentScore += 1;
        blueEatenCount += 1;
        addPopup(nx, ny, "+1", "#60a5fa");
        spawnBlueBall();

        if (blueEatenCount % 5 === 0) {
          spawnBigRedBall();
        }
        updateHud();
      }

      if (bigRedBall && nx === bigRedBall.x && ny === bigRedBall.y) {
        const elapsedSec = (now - bigRedBall.spawnedAt) / 1000;
        const pts = calcBigRedPoints(elapsedSec);
        if (pts > 0) {
          ateSomething = true;
          currentScore += pts;
          addPopup(nx, ny, `+${pts}`, "#f87171");
          updateHud();
        }
        clearBigRedBall();
      }

      if (!ateSomething) {
        snake.pop();
      }
    }

    function render(now: number) {
      if (!isRunning || !canvas || !ctx) return;

      const elapsedSec = Math.max(0, (now - roundStartTime) / 1000);
      const targetMult = getTargetSpeedMultiplier(elapsedSec);
      currentSmoothMultiplier += (targetMult - currentSmoothMultiplier) * 0.03;
      const dynamicStepMs = Math.max(68, BASE_STEP_MS / currentSmoothMultiplier);

      if (bigRedBall) {
        const redElapsed = (now - bigRedBall.spawnedAt) / 1000;
        const remaining = Math.max(0, 5.0 - redElapsed);
        if (remaining <= 0) {
          clearBigRedBall();
        } else {
          setRedCountdown(`${remaining.toFixed(1)}s`);
        }
      }

      if (now - lastMoveTime >= dynamicStepMs) {
        lastMoveTime = now;
        stepGame(now);
      }

      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.strokeStyle = "rgba(255, 255, 255, 0.035)";
      ctx.lineWidth = 1;
      for (let x = 0; x <= canvas.width; x += CELL) {
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, canvas.height);
        ctx.stroke();
      }
      for (let y = 0; y <= canvas.height; y += CELL) {
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(canvas.width, y);
        ctx.stroke();
      }

      if (blueBall) {
        const bx = blueBall.x * CELL + CELL / 2;
        const by = blueBall.y * CELL + CELL / 2;
        const pulse = 1 + Math.sin(now / 180) * 0.12;
        ctx.save();
        ctx.shadowColor = "#3b82f6";
        ctx.shadowBlur = 14;
        ctx.fillStyle = "#3b82f6";
        ctx.beginPath();
        ctx.arc(bx, by, CELL * 0.31 * pulse, 0, Math.PI * 2);
        ctx.fill();

        ctx.fillStyle = "#dbeafe";
        ctx.beginPath();
        ctx.arc(bx - 2, by - 2, CELL * 0.1, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }

      if (bigRedBall) {
        const rx = bigRedBall.x * CELL + CELL / 2;
        const ry = bigRedBall.y * CELL + CELL / 2;
        const redElapsed = (now - bigRedBall.spawnedAt) / 1000;
        const ratio = Math.max(0, 1 - redElapsed / 5.0);
        const pulse = 1 + Math.sin(now / 110) * 0.14;

        ctx.save();
        ctx.strokeStyle = "rgba(248, 113, 113, 0.85)";
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.arc(rx, ry, CELL * 0.68, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * ratio);
        ctx.stroke();

        ctx.shadowColor = "#ef4444";
        ctx.shadowBlur = 20;
        ctx.fillStyle = "#ef4444";
        ctx.beginPath();
        ctx.arc(rx, ry, CELL * 0.48 * pulse, 0, Math.PI * 2);
        ctx.fill();

        ctx.fillStyle = "#fee2e2";
        ctx.beginPath();
        ctx.arc(rx - 3, ry - 3, CELL * 0.14, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }

      for (let i = snake.length - 1; i >= 0; i--) {
        const seg = snake[i];
        const sx = seg.x * CELL + 2;
        const sy = seg.y * CELL + 2;
        const size = CELL - 4;
        const isHead = i === 0;

        ctx.save();
        if (isHead) {
          ctx.shadowColor = "#34d399";
          ctx.shadowBlur = 12;
          ctx.fillStyle = "#10b981";
        } else {
          const alpha = Math.max(0.42, 1 - (i / (snake.length + 4)) * 0.55);
          ctx.fillStyle = `rgba(52, 211, 153, ${alpha.toFixed(2)})`;
        }

        ctx.beginPath();
        if (typeof (ctx as any).roundRect === "function") {
          (ctx as any).roundRect(sx, sy, size, size, isHead ? 7 : 5);
        } else {
          ctx.rect(sx, sy, size, size);
        }
        ctx.fill();

        if (isHead) {
          ctx.fillStyle = "#062016";
          const cx = seg.x * CELL + CELL / 2;
          const cy = seg.y * CELL + CELL / 2;
          const ex1 = cx + (dir.x !== 0 ? dir.x * 4 : -4);
          const ey1 = cy + (dir.y !== 0 ? dir.y * 4 : -4);
          const ex2 = cx + (dir.x !== 0 ? dir.x * 4 : 4);
          const ey2 = cy + (dir.y !== 0 ? dir.y * 4 : 4);
          ctx.beginPath();
          ctx.arc(ex1, ey1, 2, 0, Math.PI * 2);
          ctx.arc(ex2, ey2, 2, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();
      }

      floatingPopups = floatingPopups.filter((p) => {
        const age = (now - p.born) / 700;
        if (age >= 1) return false;
        ctx.save();
        ctx.globalAlpha = 1 - age;
        ctx.fillStyle = p.color;
        ctx.font = "800 14px 'Plus Jakarta Sans', sans-serif";
        ctx.textAlign = "center";
        ctx.fillText(p.text, p.x, p.y - age * 26);
        ctx.restore();
        return true;
      });

      rafId = requestAnimationFrame(render);
    }

    function setDirection(nx: number, ny: number) {
      if (nx === -dir.x && ny === -dir.y) return;
      nextDir = { x: nx, y: ny };
    }

    function onKeyDown(e: KeyboardEvent) {
      if (!isRunning) return;
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA") return;
      if (e.key === "ArrowUp" || e.key === "w" || e.key === "W") {
        e.preventDefault();
        setDirection(0, -1);
      } else if (e.key === "ArrowDown" || e.key === "s" || e.key === "S") {
        e.preventDefault();
        setDirection(0, 1);
      } else if (e.key === "ArrowLeft" || e.key === "a" || e.key === "A") {
        e.preventDefault();
        setDirection(-1, 0);
      } else if (e.key === "ArrowRight" || e.key === "d" || e.key === "D") {
        e.preventDefault();
        setDirection(1, 0);
      }
    }

    function onTouchStart(e: TouchEvent) {
      if (!isRunning || e.touches.length !== 1) return;
      touchStart = { x: e.touches[0].clientX, y: e.touches[0].clientY };
    }

    function onTouchMove(e: TouchEvent) {
      if (!isRunning || !touchStart || e.touches.length !== 1) return;
      const dx = e.touches[0].clientX - touchStart.x;
      const dy = e.touches[0].clientY - touchStart.y;
      if (Math.abs(dx) < 16 && Math.abs(dy) < 16) return;
      if (Math.abs(dx) > Math.abs(dy)) {
        setDirection(dx > 0 ? 1 : -1, 0);
      } else {
        setDirection(0, dy > 0 ? 1 : -1);
      }
      touchStart = { x: e.touches[0].clientX, y: e.touches[0].clientY };
    }

    resizeCanvas();
    if (isRunning) {
      const now = performance.now();
      resetRoundAndScore(now);
      lastMoveTime = now;
      rafId = requestAnimationFrame(render);
    }

    const onResize = () => resizeCanvas();
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onResize);
    overlay.addEventListener("touchstart", onTouchStart, { passive: true });
    overlay.addEventListener("touchmove", onTouchMove, { passive: true });

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => resizeCanvas());
      ro.observe(overlay);
    }

    return () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onResize);
      overlay.removeEventListener("touchstart", onTouchStart);
      overlay.removeEventListener("touchmove", onTouchMove);
      ro?.disconnect();
    };
  }, [phase]);

  const cls =
    phase === "active"
      ? "vp-snake-overlay active"
      : phase === "zoom-out"
        ? "vp-snake-overlay zoom-out-exit"
        : "vp-snake-overlay";

  return (
    <div
      ref={overlayRef}
      className={cls}
      onClick={(e) => e.stopPropagation()}
    >
      <canvas ref={canvasRef} className="vp-snake-canvas" />

      <div className="vp-snake-center-brand" aria-hidden="true">
        <img
          className="vp-snake-center-logo"
          src="/vp-snake-logo.png"
          alt="YOUR STUDY"
        />
        <div className="vp-snake-center-text">
          Loading Lecture<span className="vp-anim-dots">{dotsText}</span>
        </div>
      </div>

      <div className="vp-snake-hud">
        <div className="vp-snake-pill">
          <span>
            SCORE: <strong style={{ color: "#60a5fa" }}>{score}</strong>
          </span>
          <span style={{ opacity: 0.4 }}>|</span>
          <span>
            ROUND: <strong>{round}</strong>/5
          </span>
        </div>

        <div className={`vp-snake-big-timer ${redCountdown ? "show" : ""}`}>
          <span>RED BONUS</span>
          <span>{redCountdown || "5.0s"}</span>
        </div>
      </div>
    </div>
  );
}
