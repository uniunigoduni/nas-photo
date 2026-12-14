(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.NasPhotoLayout = api;
})(typeof globalThis === 'object' ? globalThis : this, function () {
  'use strict';

  function safeRatio(value) {
    const ratio = Number(value);
    return Number.isFinite(ratio) && ratio > 0 ? ratio : 4 / 3;
  }

  function fittedHeight(sum, count, width, gap) {
    return (width - gap * Math.max(0, count - 1)) / sum;
  }

  function createRow(inputRatios, start, end, height, width, gap, justified) {
    const count = end - start;
    const widths = new Array(count);
    let used = 0;
    for (let i = 0; i < count; i += 1) {
      const itemWidth = safeRatio(inputRatios[start + i]) * height;
      widths[i] = itemWidth;
      used += itemWidth;
    }
    if (justified && count > 0) {
      const available = width - gap * Math.max(0, count - 1);
      widths[count - 1] += available - used;
    }
    return {start, end, height, widths, gap, justified};
  }

  function computeJustifiedRows(inputRatios, containerWidth, targetHeight, gap) {
    const total = inputRatios.length;
    const width = Math.max(1, Number(containerWidth) || 1);
    const target = Math.max(24, Number(targetHeight) || 180);
    const spacing = Math.max(0, Number(gap) || 0);
    const maximumSpacing = Math.max(spacing, Math.min(32, spacing * 3));
    const rows = [];
    let start = 0;
    let sum = 0;

    for (let index = 0; index < total; index += 1) {
      const ratio = safeRatio(inputRatios[index]);
      const end = index + 1;
      const candidateSum = sum + ratio;
      const count = end - start;
      const naturalWidth = candidateSum * target + spacing * Math.max(0, count - 1);
      if (naturalWidth <= width) {
        sum = candidateSum;
        continue;
      }

      if (count > 1) {
        const previousCount = count - 1;
        const expandedGap = previousCount > 1
          ? (width - sum * target) / (previousCount - 1)
          : Number.POSITIVE_INFINITY;
        if (expandedGap >= spacing && expandedGap <= maximumSpacing) {
          rows.push(createRow(inputRatios, start, end - 1, target, width, expandedGap, true));
          start = end - 1;
          sum = ratio;
          continue;
        }
      }

      const height = fittedHeight(candidateSum, count, width, spacing);
      rows.push(createRow(inputRatios, start, end, height, width, spacing, true));
      start = end;
      sum = 0;
    }

    if (start < total) {
      const end = total;
      const count = end - start;
      const naturalWidth = sum * target + spacing * Math.max(0, count - 1);
      if (naturalWidth > width) {
        const height = fittedHeight(sum, count, width, spacing);
        rows.push(createRow(inputRatios, start, end, height, width, spacing, true));
      } else {
        const expandedGap = count > 1 ? (width - sum * target) / (count - 1) : spacing;
        const fillLastRow = naturalWidth >= width * 0.85 &&
          expandedGap >= spacing && expandedGap <= maximumSpacing;
        rows.push(createRow(
          inputRatios, start, end, target, width,
          fillLastRow ? expandedGap : spacing,
          fillLastRow
        ));
      }
    }

    return rows;
  }

  // Add document-space offsets without changing the existing row breaks or widths.
  function positionJustifiedRows(rows, gap) {
    let top = 0;
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];
      row.top = top;
      row.bottom = top + Math.max(1, row.height);
      top = row.bottom + (index + 1 < rows.length ? gap : 0);
    }
    return top;
  }

  // End-exclusive row window, found in O(log rows) even for very large libraries.
  function visibleJustifiedRows(rows, top, bottom) {
    if (!rows.length) return {start: 0, end: 0};
    let lo = 0;
    let hi = rows.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (rows[mid].bottom <= top) lo = mid + 1;
      else hi = mid;
    }
    const start = Math.min(lo, rows.length - 1);
    lo = start;
    hi = rows.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (rows[mid].top < bottom) lo = mid + 1;
      else hi = mid;
    }
    return {start, end: Math.max(start + 1, lo)};
  }

  // Find a photo's row by its stable position in the sorted media list.
  function justifiedRowForItem(rows, itemIndex) {
    let lo = 0;
    let hi = rows.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (rows[mid].end <= itemIndex) lo = mid + 1;
      else hi = mid;
    }
    return rows[lo]?.start <= itemIndex ? rows[lo] : null;
  }

  return {computeJustifiedRows, positionJustifiedRows, visibleJustifiedRows, justifiedRowForItem};
});
