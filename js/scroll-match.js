"use strict";

// Vertical registration for two screen-recording thumbnails at the same scale.
// All distances refer to the thumbnail, never to the original video resolution.
const ScrollMatch = (() => {
  const BINS = 64;
  const MIN_POWER = 4 * 4 * BINS;
  const uncertain = () => ({kind: "uncertain", dy: 0, subpixel: 0, top: 0, bottom: 0});

  function describe(rgba, width, height) {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 80 || width > 512 ||
        height < 64 || height > 1024 || rgba?.length !== width * height * 4) return null;
    // Sample away from both edges (scroll thumb, phone frame). Blur a little
    // vertically to preserve small glyphs even after fractional-pixel motion.
    const lum = new Uint8Array(height * BINS), values = new Int8Array(height * BINS);
    const power = new Int32Array(height), active = [];
    const margin = Math.floor(width * 0.03);
    const edge = Array.from({length: BINS + 1}, (_, i) => margin + Math.round((width - 2*margin) * i / BINS));
    for (let y = 0; y < height; y++) {
      for (let i = 0; i < BINS; i++) {
        let sum = 0;
        for (let x = edge[i]; x < edge[i+1]; x++) {
          const k = 4 * (width*y + x);
          sum += 3*rgba[k] + 6*rgba[k+1] + rgba[k+2];
        }
        lum[y*BINS+i] = Math.round(sum / (10 * (edge[i+1] - edge[i])));
      }
    }
    const row = new Int16Array(BINS);
    for (let y = 0; y < height; y++) {
      const p = y*BINS, up = Math.max(0, p-BINS), down = Math.min((height-1)*BINS, p+BINS);
      for (let i = 0; i < BINS; i++) row[i] = (lum[up+i] + 2*lum[p+i] + lum[down+i] + 2) >> 2;
      // Local contrast gives ink on a light or dark background similar weight.
      // Suppress small compression changes and plain horizontal separators.
      let energy = 0;
      for (let i = 0; i < BINS; i++) {
        const base = (row[Math.max(0,i-3)] + row[Math.max(0,i-1)] +
                      row[Math.min(BINS-1,i+1)] + row[Math.min(BINS-1,i+3)] + 2) >> 2;
        const v = row[i] - base;
        const ink = v < 0 ? Math.max(-127, Math.min(0,v+4)) : Math.min(127,Math.max(0,v-4));
        values[p+i] = ink;
        energy += ink*ink;
      }
      power[y] = energy;
      if (energy >= MIN_POWER) active.push(y);
    }
    return {width, height, values, power, active};
  }

  // One minus the normalized squared difference. A blank pair provides no vote.
  function similarity(a, i, b, j) {
    const x = a.power[i], y = b.power[j];
    if (!x || !y) return 0;
    let dot = 0;
    const u = a.values, v = b.values;
    for (let k = i*BINS, z = j*BINS, end = k+BINS; k < end; k++,z++) dot += u[k] * v[z];
    return 2*dot / (x+y);
  }

  // Check the fractional alignment too. Otherwise rounding half a thumbnail
  // pixel can turn a real match into a weaker peak than a repeated line.
  function adjustedQuality(a,b,d,f,from,to) {
    const step = f < 0 ? -BINS : BINS, mix = Math.abs(f)/2;
    const u = a.values, v = b.values;
    let score = 0, count = 0;
    for (let y = from; y < to; y++) {
      const i = y+d;
      if (a.power[i] < MIN_POWER && b.power[y] < MIN_POWER) continue;
      let diff = 0, energy = 0;
      for (let k = i*BINS, z = y*BINS, end = k+BINS; k < end; k++,z++) {
        const x = u[k] + (u[k+step]-u[k])*mix, r = v[z] + (v[z-step]-v[z])*mix;
        diff += (x-r)*(x-r);
        energy += x*x+r*r;
      }
      if (energy < MIN_POWER) continue;
      score += Math.max(0,1-diff/energy);
      count++;
    }
    return count ? score/count : 0;
  }

  // Verify both matches and missing rows across the moving band. Matching a
  // single icon or a repeated merchant line cannot justify stitching a page.
  function verify(a, b, d, start, end, still) {
    const from = start + Math.max(0,-d), to = end - Math.max(0,d);
    let first = to, last = from, sum = 0, count = 0, good = 0, minus = 0, center = 0, plus = 0;
    for (let y = from; y < to; y++) {
      const i = y+d;
      if (a.power[i] < MIN_POWER && b.power[y] < MIN_POWER) continue;
      const s = similarity(a,i,b,y);
      count++;
      sum += Math.max(0,s);
      if (s < 0.65 || (still[i] && still[y])) continue;
      if (y < first) first = y;
      last = y;
      good++;
      if (i > 0 && i+1 < a.height) {
        minus += similarity(a,i-1,b,y);
        center += s;
        plus += similarity(a,i+1,b,y);
      }
    }
    if (good < 7 || last-first < Math.max(14, a.height*0.1) || sum < count*0.69) return null;
    const curve = 2*center - minus - plus;
    const refined = curve > 0 ? Math.max(-0.5,Math.min(0.5,(plus-minus)/(2*curve))) : 0;
    let quality = sum/count;
    if (Math.abs(refined) > 0.06) quality = Math.max(quality,adjustedQuality(a,b,d,refined,from,to));
    if (quality < 0.91) return null;
    return {dy:d, subpixel:d+refined, top:first+Math.min(0,d), bottom:last+Math.max(0,d)+1,
      quality, good};
  }

  function compare(a, b) {
    if (!a || !b || a.width !== b.width || a.height !== b.height || !a.active.length || !b.active.length)
      return uncertain();
    const h = a.height, border = Math.floor(h*0.03), still = new Uint8Array(h);
    let start = h, end = 0, changed = 0, active = 0, sameScore = 0;
    for (let i = border; i < h-border; i++) {
      if (a.power[i] < MIN_POWER && b.power[i] < MIN_POWER) continue;
      active++;
      const s = similarity(a,i,b,i);
      sameScore += Math.max(0,s);
      if (s > 0.92) { still[i] = 1; continue; }
      if (i < start) start = i;
      end = i+1;
      changed++;
    }
    if (active < 7) return uncertain();
    if (changed <= Math.max(2,active*0.025))
      return {kind:"same",dy:0,subpixel:0,top:0,bottom:h};
    // Vote only with textured rows. Stationary app controls must not decide
    // the shift, and a jump past the observable overlap is never extrapolated.
    const limit = Math.floor(h*0.65), votes = new Float32Array(2*limit+3);
    for (let n = 0; n < a.active.length;) {
      // One strong anchor in each four-pixel strip is enough for voting;
      // verification checks every textured row at full vertical resolution.
      let i = a.active[n++];
      const until = (i|3)+1;
      while (n < a.active.length && a.active[n] < until) {
        const next = a.active[n++];
        if (a.power[next] > a.power[i]) i = next;
      }
      if (i < start || i >= end) continue;
      for (let m = 0; m < b.active.length; m++) {
        const j = b.active[m];
        if (j < start || j < i-limit) continue;
        if (j >= end || j > i+limit) break;
        if (i === j || (still[i] && still[j])) continue;
        if (a.power[i] > b.power[j]*6 || b.power[j] > a.power[i]*6) continue;
        const s = similarity(a,i,b,j);
        if (s > 0.55) votes[i-j+limit+1] += s-0.55;
      }
    }
    const peaks = [];
    for (let k = 1; k < votes.length-1; k++) {
      if (votes[k] >= 0.55 && votes[k] > votes[k-1] && votes[k] >= votes[k+1]) peaks.push(k);
    }
    peaks.sort((i,j) => votes[j]-votes[i]);
    const offsets = new Set(peaks.slice(0,12).map(k => k-limit-1)), fits = [];
    // A small bounce may move less than a pixel. Its best anchor rows are
    // often still marked stationary. Never let a repeated line win by default.
    if (sameScore >= active*0.7) { offsets.add(1); offsets.add(-1); }
    for (const d of offsets) {
      const fit = verify(a,b,d,start,end,still);
      if (fit) fits.push(fit);
    }
    if (!fits.length && sameScore >= active*0.98 && changed <= active*0.1)
      return {kind:"same",dy:0,subpixel:0,top:0,bottom:h};
    if (!fits.length) return uncertain();
    fits.sort((x,y) => y.quality-x.quality);
    const best = fits[0];
    // Periodic lists may admit equally good offsets in either direction.
    // A single defensible solution is required to avoid dropping purchases.
    const gap = Math.max(0.016, Math.min(0.05, 1-best.quality));
    if (fits.slice(1).some(f => f.quality >= best.quality-gap && f.good >= best.good*0.42))
      return uncertain();
    return {kind:"move",dy:best.dy,subpixel:best.subpixel,top:best.top,bottom:best.bottom};
  }
  return {describe, compare};
})();

if (typeof module !== "undefined" && module.exports) module.exports = ScrollMatch;
