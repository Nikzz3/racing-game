import { lerp, ease } from "./rigs";

/** The game's own title lockup over the valley. */
export function endCard(host: HTMLElement): (t: number) => void {
  host.innerHTML = `
    <div data-scrim style="position:absolute;inset:0;background:radial-gradient(ellipse 58% 40% at 50% 60%, rgba(26,14,12,.78), rgba(26,14,12,.5) 50%, transparent)"></div>
    <div style="position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;font-family:'Barlow Condensed';text-transform:uppercase;color:#fff9ef;text-align:center">
      <img data-mark src="/favicon.svg" width="190" height="154" alt="" />
      <div data-title style="font-weight:800;font-style:italic;font-size:218px;line-height:.86;margin-top:22px;letter-spacing:-.01em;white-space:nowrap;filter:drop-shadow(0 6px 40px rgba(10,16,23,.55))">Sunset Ridge</div>
      <div data-sub style="font-weight:800;font-style:italic;font-size:84px;line-height:1;color:#ff6a35;letter-spacing:.42em;margin:16px 0 0 .42em">Racing</div>
    </div>`;
  const find = (name: string) => host.querySelector<HTMLElement>(`[data-${name}]`)!;
  const enter = (el: HTMLElement, t: number, from: number, x: number, y: number) => {
    const u = 1 - (1 - Math.min(1, Math.max(0, (t - from) / 0.6))) ** 4;
    el.style.opacity = String(u * (1 - ease(t, 5.2, 5.8)));
    el.style.transform = `translate(${lerp(x, 0, u)}px, ${lerp(y, 0, u)}px) scale(${1 + t * 0.004})`;
  };
  return (t) => {
    find("scrim").style.opacity = String(ease(t, 0, 0.8) * (1 - ease(t, 5.2, 5.9)));
    enter(find("mark"), t, 0, 0, -60);
    enter(find("title"), t, 0.08, -160, 0);
    enter(find("sub"), t, 0.25, 160, 0);
  };
}
