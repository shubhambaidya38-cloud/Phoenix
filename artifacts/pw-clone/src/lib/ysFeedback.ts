let toastTimer: ReturnType<typeof setTimeout> | null = null;

export function ysToast(msg: string) {
  if (typeof document === "undefined") return;
  let el = document.getElementById("ys-global-toast");
  if (!el) {
    el = document.createElement("div");
    el.id = "ys-global-toast";
    el.className = "ys-toast";
    document.body.appendChild(el);
  }
  el.textContent = msg;
  el.classList.add("show");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el?.classList.remove("show");
  }, 2300);
}

export function triggerCelebration() {
  if (typeof document === "undefined") return;
  const colors = ["#fbbf24", "#34d399", "#a855f7", "#38bdf8", "#f472b6"];
  const layer = document.createElement("div");
  layer.className = "celebration-layer";
  document.body.appendChild(layer);
  for (let i = 0; i < 28; i++) {
    const piece = document.createElement("i");
    piece.className = "confetti-piece";
    piece.style.left = Math.random() * 100 + "%";
    piece.style.background = colors[i % colors.length];
    piece.style.animationDelay = Math.random() * 0.2 + "s";
    layer.appendChild(piece);
    setTimeout(() => piece.remove(), 1700);
  }
  setTimeout(() => layer.remove(), 1900);
}
