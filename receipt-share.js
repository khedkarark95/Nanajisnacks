/* Nanaji Snacks Corner POS — Receipt Sharing & Export Module
 * Zero external dependencies. Works 100% offline in Android Chrome & Windows Chrome/Edge PWAs.
 * Supports: WhatsApp Share, Web Share API, Binary PDF (Marathi-safe), Print, Clipboard Copy, PNG Image Share.
 * Compatible with Node.js (CommonJS) for automated unit testing.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.NSC_RECEIPT_SHARE = factory();
  }
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  function fmtMoney(n) {
    return '₹' + (Number(n) || 0).toFixed(2);
  }

  function sanitizeFilenamePart(s) {
    return String(s || 'BILL').replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'BILL';
  }

  function formatDateTime(iso) {
    try {
      return new Date(iso || Date.now()).toLocaleString('en-IN', {
        dateStyle: 'medium',
        timeStyle: 'short'
      });
    } catch (e) {
      return String(iso || '');
    }
  }

  /* ==================== 1. PURE RECEIPT TEXT FORMATTER ==================== */
  function formatReceiptText(bill, settings, lang) {
    const s = settings || {};
    const isMr = lang !== 'en';
    const b = bill || {};
    const items = Array.isArray(b.items) ? b.items : [];
    const shopPrimary = isMr ? (s.shopNameMr || s.shopNameEn || 'Nanaji Snacks Corner') : (s.shopNameEn || s.shopNameMr || 'Nanaji Snacks Corner');
    const dt = formatDateTime(b.createdAt);
    const total = Number(b.total || 0);
    const subtotal = Number(b.subtotal != null ? b.subtotal : total);
    const discount = Number(b.discount || 0);
    const tax = Number(b.tax || 0);
    const paid = Number(b.paidAmount || 0);
    const due = Math.max(0, total - paid);
    const divider = '--------------------------------';

    const lines = [];
    lines.push(shopPrimary);
    if (s.shopNameEn && s.shopNameMr && s.shopNameEn !== s.shopNameMr) {
      lines.push(isMr ? s.shopNameEn : s.shopNameMr);
    }
    if (s.address) lines.push(s.address);
    if (s.phone) lines.push((isMr ? 'फोन: ' : 'Phone: ') + s.phone);
    lines.push(divider);
    lines.push(`${isMr ? 'बिल क्र.' : 'Bill No'}: ${b.billNo || 'PREVIEW'}`);
    lines.push(`${isMr ? 'दिनांक' : 'Date'}: ${dt}`);
    if (b.tableName) lines.push(`${isMr ? 'टेबल' : 'Table'}: ${b.tableName}`);
    lines.push(divider);

    items.forEach((it) => {
      const name = isMr ? (it.nameMr || it.nameEn || 'Item') : (it.nameEn || it.nameMr || 'Item');
      const qty = Number(it.qty || 0);
      const rate = Number(it.unitPrice || 0);
      const lineTotal = Number(it.lineTotal != null ? it.lineTotal : qty * rate);
      lines.push(`• ${name}`);
      lines.push(`  ${qty} x ${fmtMoney(rate)} = ${fmtMoney(lineTotal)}`);
    });

    lines.push(divider);
    lines.push(`${isMr ? 'एकूण रक्कम (Subtotal)' : 'Subtotal'}: ${fmtMoney(subtotal)}`);
    if (discount > 0) {
      lines.push(`${isMr ? 'सूट (Discount)' : 'Discount'}: -${fmtMoney(discount)}`);
    }
    if (tax > 0) {
      const taxLabel = b.taxLabel ? ` (${b.taxLabel})` : '';
      lines.push(`${isMr ? 'कर (Tax)' : 'Tax'}${taxLabel}: ${fmtMoney(tax)}`);
    }
    lines.push(`${isMr ? 'अंतिम बिल (Grand Total)' : 'Grand Total'}: ${fmtMoney(total)}`);
    lines.push(`${isMr ? 'पेमेंट प्रकार' : 'Payment'}: ${String(b.payMethod || 'cash').toUpperCase()} (${String(b.payStatus || 'paid').toUpperCase()})`);
    lines.push(`${isMr ? 'भरलेली रक्कम' : 'Paid'}: ${fmtMoney(paid)}`);
    if (due > 0) {
      lines.push(`${isMr ? 'बाकी रक्कम' : 'Balance Due'}: ${fmtMoney(due)}`);
    }
    if (b.remarks) {
      lines.push(`${isMr ? 'शेरा' : 'Note'}: ${b.remarks}`);
    }
    lines.push(divider);
    lines.push(s.footerNote || (isMr ? 'धन्यवाद! पुन्हा भेट द्या.' : 'Thank you! Visit Again.'));
    return lines.join('\n');
  }

  /* ==================== 2. PURE BINARY PDF 1.4 WRITER (JPEG EMBED) ==================== */
  // Embeds a crisp rasterized receipt JPEG into a valid standalone PDF 1.4 document.
  // This guarantees 100% accurate Marathi/Devanagari glyph shaping in all PDF viewers offline.
  function concatUint8(chunks) {
    let total = 0;
    for (const c of chunks) total += c.length;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.length;
    }
    return out;
  }

  function asciiBytes(str) {
    const out = new Uint8Array(str.length);
    for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0xff;
    return out;
  }

  function dataUrlToUint8(dataUrl) {
    const idx = dataUrl.indexOf(',');
    const b64 = idx >= 0 ? dataUrl.slice(idx + 1) : dataUrl;
    if (typeof atob === 'function') {
      const bin = atob(b64);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
    return new Uint8Array(Buffer.from(b64, 'base64'));
  }

  function wrapJpegInPdf(jpegBytes, imgWidthPx, imgHeightPx, options = {}) {
    // Thermal-friendly PDF page width: 226.77pt (~80mm) or A4 margin scaling
    const marginPt = options.marginPt != null ? options.marginPt : 16;
    const pageW = options.pageWidthPt || 260; // ~91.7mm receipt width with clean margins
    const drawW = pageW - marginPt * 2;
    const scale = drawW / Math.max(1, imgWidthPx);
    const drawH = imgHeightPx * scale;
    const pageH = Math.ceil(drawH + marginPt * 2);

    const contentStream = `q\n${drawW.toFixed(2)} 0 0 ${drawH.toFixed(2)} ${marginPt.toFixed(2)} ${marginPt.toFixed(2)} cm\n/Im0 Do\nQ\n`;
    const contentBytes = asciiBytes(contentStream);

    const parts = [];
    const offsets = [0]; // object 0 is free
    let bytePos = 0;

    function push(bytes) {
      parts.push(bytes);
      bytePos += bytes.length;
    }

    function beginObj(num) {
      offsets[num] = bytePos;
      push(asciiBytes(`${num} 0 obj\n`));
    }

    function endObj() {
      push(asciiBytes('\nendobj\n'));
    }

    push(asciiBytes('%PDF-1.4\n%\xFF\xFF\xFF\xFF\n'));

    // 1: Catalog
    beginObj(1);
    push(asciiBytes('<< /Type /Catalog /Pages 2 0 R >>'));
    endObj();

    // 2: Pages
    beginObj(2);
    push(asciiBytes('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'));
    endObj();

    // 3: Page
    beginObj(3);
    push(asciiBytes(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageW.toFixed(2)} ${pageH.toFixed(2)}] ` +
      `/Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>`
    ));
    endObj();

    // 4: JPEG Image XObject
    beginObj(4);
    push(asciiBytes(
      `<< /Type /XObject /Subtype /Image /Width ${Math.round(imgWidthPx)} /Height ${Math.round(imgHeightPx)} ` +
      `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpegBytes.length} >>\nstream\n`
    ));
    push(jpegBytes);
    push(asciiBytes('\nendstream'));
    endObj();

    // 5: Content Stream
    beginObj(5);
    push(asciiBytes(`<< /Length ${contentBytes.length} >>\nstream\n`));
    push(contentBytes);
    push(asciiBytes('endstream'));
    endObj();

    const xrefPos = bytePos;
    let xref = `xref\n0 6\n0000000000 65535 f \n`;
    for (let i = 1; i <= 5; i++) {
      xref += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
    }
    push(asciiBytes(xref));
    push(asciiBytes(`trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`));

    return concatUint8(parts);
  }

  /* ==================== 3. HIGH-DPI CANVAS RECEIPT RENDERER ==================== */
  function wrapTextLines(ctx, text, maxWidth) {
    const words = String(text || '').split(/\s+/);
    const lines = [];
    let current = '';
    for (const w of words) {
      const test = current ? current + ' ' + w : w;
      if (ctx.measureText(test).width > maxWidth && current) {
        lines.push(current);
        current = w;
      } else {
        current = test;
      }
    }
    if (current) lines.push(current);
    return lines.length ? lines : [''];
  }

  function renderReceiptCanvas(bill, settings, lang, options = {}) {
    const s = settings || {};
    const b = bill || {};
    const isMr = lang !== 'en';
    const items = Array.isArray(b.items) ? b.items : [];
    const scale = options.scale || 2;
    const width = options.width || 420;
    const padX = 22;
    const innerW = width - padX * 2;
    const fontFamily = '"Noto Sans Devanagari", "Nirmala UI", "Kohinoor Devanagari", "Mangal", system-ui, -apple-system, sans-serif';

    const colQtyX = width - padX - 135;
    const colRateX = width - padX - 78;
    const colAmtX = width - padX;
    const nameMaxW = colQtyX - padX - 24;

    const total = Number(b.total || 0);
    const subtotal = Number(b.subtotal != null ? b.subtotal : total);
    const discount = Number(b.discount || 0);
    const tax = Number(b.tax || 0);
    const paid = Number(b.paidAmount || 0);
    const due = Math.max(0, total - paid);
    const dt = formatDateTime(b.createdAt);

    // First pass: measure total height accurately
    const measureCanvas = document.createElement('canvas');
    measureCanvas.width = 10;
    measureCanvas.height = 10;
    const mctx = measureCanvas.getContext('2d');

    let estH = 30;
    estH += 28; // Shop Name MR
    if (s.shopNameEn && s.shopNameMr && s.shopNameEn !== s.shopNameMr) estH += 19;
    if (s.address) {
      mctx.font = `12px ${fontFamily}`;
      estH += wrapTextLines(mctx, s.address, innerW).length * 16;
    }
    if (s.phone) estH += 18;
    estH += 16; // divider
    estH += 20; // Bill No & Date
    if (b.tableName) estH += 18;
    estH += 16; // divider
    estH += 22; // table header

    mctx.font = `13px ${fontFamily}`;
    const measuredItems = items.map((it) => {
      const name = isMr ? (it.nameMr || it.nameEn || 'Item') : (it.nameEn || it.nameMr || 'Item');
      const nameLines = wrapTextLines(mctx, name, nameMaxW);
      const rowH = Math.max(22, nameLines.length * 17 + 6);
      estH += rowH;
      return { it, nameLines, rowH };
    });

    estH += 16; // divider
    estH += 22; // Subtotal
    if (discount > 0) estH += 20;
    if (tax > 0) estH += 20;
    estH += 30; // Grand Total
    estH += 20; // Payment method & status
    estH += 20; // Paid amount
    if (due > 0) estH += 20;
    if (b.remarks) {
      mctx.font = `12px ${fontFamily}`;
      estH += wrapTextLines(mctx, `${isMr ? 'शेरा' : 'Note'}: ${b.remarks}`, innerW).length * 16 + 6;
    }
    estH += 18; // divider
    mctx.font = `12px ${fontFamily}`;
    const footerLines = wrapTextLines(mctx, s.footerNote || (isMr ? 'धन्यवाद! पुन्हा भेट द्या.' : 'Thank you! Visit Again.'), innerW);
    estH += footerLines.length * 17 + 26;

    // Second pass: crisp 2x DPR render
    const canvas = document.createElement('canvas');
    canvas.width = width * scale;
    canvas.height = Math.ceil(estH) * scale;
    const ctx = canvas.getContext('2d');
    ctx.scale(scale, scale);

    // Pure white receipt background
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, estH);

    // Subtle outer border
    ctx.strokeStyle = '#e7e5e4';
    ctx.lineWidth = 1;
    ctx.strokeRect(0.5, 0.5, width - 1, estH - 1);

    let y = 26;

    function drawDashedLine(yPos) {
      ctx.save();
      ctx.strokeStyle = '#a8a29e';
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(padX, yPos);
      ctx.lineTo(width - padX, yPos);
      ctx.stroke();
      ctx.restore();
    }

    // Header
    ctx.fillStyle = '#1c1917';
    ctx.textAlign = 'center';
    ctx.font = `bold 20px ${fontFamily}`;
    ctx.fillText(isMr ? (s.shopNameMr || s.shopNameEn || 'Nanaji Snacks Corner') : (s.shopNameEn || s.shopNameMr || 'Nanaji Snacks Corner'), width / 2, y);
    y += 22;

    if (s.shopNameEn && s.shopNameMr && s.shopNameEn !== s.shopNameMr) {
      ctx.fillStyle = '#57534e';
      ctx.font = `13px ${fontFamily}`;
      ctx.fillText(isMr ? s.shopNameEn : s.shopNameMr, width / 2, y);
      y += 18;
    }

    if (s.address) {
      ctx.fillStyle = '#44403c';
      ctx.font = `12px ${fontFamily}`;
      for (const ln of wrapTextLines(ctx, s.address, innerW)) {
        ctx.fillText(ln, width / 2, y);
        y += 16;
      }
    }
    if (s.phone) {
      ctx.fillStyle = '#44403c';
      ctx.font = `12px ${fontFamily}`;
      ctx.fillText((isMr ? 'फोन: ' : 'Tel: ') + s.phone, width / 2, y);
      y += 16;
    }

    y += 4;
    drawDashedLine(y);
    y += 18;

    // Bill metadata
    ctx.fillStyle = '#1c1917';
    ctx.font = `bold 12.5px ${fontFamily}`;
    ctx.textAlign = 'left';
    ctx.fillText(`${isMr ? 'बिल क्र.' : 'Bill'}: ${b.billNo || 'PREVIEW'}`, padX, y);
    ctx.textAlign = 'right';
    ctx.font = `12px ${fontFamily}`;
    ctx.fillText(dt, width - padX, y);
    y += 18;

    if (b.tableName) {
      ctx.textAlign = 'left';
      ctx.font = `12px ${fontFamily}`;
      ctx.fillText(`${isMr ? 'टेबल' : 'Table'}: ${b.tableName}`, padX, y);
      y += 16;
    }

    y += 2;
    drawDashedLine(y);
    y += 17;

    // Item Table Header
    ctx.fillStyle = '#44403c';
    ctx.font = `bold 12px ${fontFamily}`;
    ctx.textAlign = 'left';
    ctx.fillText(isMr ? 'पदार्थ' : 'Item', padX, y);
    ctx.textAlign = 'right';
    ctx.fillText(isMr ? 'नग' : 'Qty', colQtyX, y);
    ctx.fillText(isMr ? 'दर' : 'Rate', colRateX, y);
    ctx.fillText(isMr ? 'रक्कम' : 'Amt', colAmtX, y);
    y += 8;

    ctx.strokeStyle = '#d6d3d1';
    ctx.beginPath();
    ctx.moveTo(padX, y);
    ctx.lineTo(width - padX, y);
    ctx.stroke();
    y += 15;

    // Items
    ctx.fillStyle = '#1c1917';
    measuredItems.forEach(({ it, nameLines, rowH }) => {
      ctx.font = `13px ${fontFamily}`;
      ctx.textAlign = 'left';
      nameLines.forEach((ln, idx) => {
        ctx.fillText(ln, padX, y + idx * 17);
      });
      ctx.textAlign = 'right';
      const qty = Number(it.qty || 0);
      const rate = Number(it.unitPrice || 0);
      const lt = Number(it.lineTotal != null ? it.lineTotal : qty * rate);
      ctx.fillText(String(qty), colQtyX, y);
      ctx.fillText(rate.toFixed(0), colRateX, y);
      ctx.fillText(lt.toFixed(2), colAmtX, y);
      y += rowH;
    });

    y += 2;
    drawDashedLine(y);
    y += 18;

    // Totals
    function drawRow(label, value, bold = false, color = '#1c1917', size = 13) {
      ctx.fillStyle = color;
      ctx.font = `${bold ? 'bold ' : ''}${size}px ${fontFamily}`;
      ctx.textAlign = 'left';
      ctx.fillText(label, padX, y);
      ctx.textAlign = 'right';
      ctx.fillText(value, width - padX, y);
      y += size + 8;
    }

    drawRow(isMr ? 'एकूण रक्कम (Subtotal)' : 'Subtotal', fmtMoney(subtotal), false, '#44403c', 12.5);
    if (discount > 0) {
      drawRow(isMr ? 'सूट (Discount)' : 'Discount', '-' + fmtMoney(discount), false, '#b91c1c', 12.5);
    }
    if (tax > 0) {
      const taxLbl = b.taxLabel ? ` (${b.taxLabel})` : '';
      drawRow(`${isMr ? 'कर (Tax)' : 'Tax'}${taxLbl}`, fmtMoney(tax), false, '#44403c', 12.5);
    }

    y += 2;
    drawRow(isMr ? 'अंतिम बिल (TOTAL)' : 'GRAND TOTAL', fmtMoney(total), true, '#0f172a', 16.5);

    // Payment details
    drawRow(
      `${isMr ? 'पेमेंट' : 'Payment'}: ${String(b.payMethod || 'cash').toUpperCase()} (${String(b.payStatus || 'paid').toUpperCase()})`,
      `${isMr ? 'जमा' : 'Paid'}: ${fmtMoney(paid)}`,
      false,
      '#44403c',
      12
    );
    if (due > 0) {
      drawRow(isMr ? 'बाकी रक्कम (Balance Due)' : 'Balance Due', fmtMoney(due), true, '#b91c1c', 12.5);
    }
    if (b.remarks) {
      ctx.fillStyle = '#57534e';
      ctx.font = `12px ${fontFamily}`;
      ctx.textAlign = 'left';
      for (const ln of wrapTextLines(ctx, `${isMr ? 'शेरा' : 'Note'}: ${b.remarks}`, innerW)) {
        ctx.fillText(ln, padX, y);
        y += 16;
      }
      y += 4;
    }

    y += 2;
    drawDashedLine(y);
    y += 18;

    // Footer
    ctx.fillStyle = '#44403c';
    ctx.font = `12px ${fontFamily}`;
    ctx.textAlign = 'center';
    for (const ln of footerLines) {
      ctx.fillText(ln, width / 2, y);
      y += 16;
    }

    return {
      canvas,
      width: canvas.width,
      height: canvas.height,
      async toPngBlob() {
        return new Promise((resolve, reject) => {
          canvas.toBlob((blob) => {
            if (blob) resolve(blob);
            else reject(new Error('Could not generate PNG image blob'));
          }, 'image/png');
        });
      },
      toJpegBytes(quality = 0.92) {
        return dataUrlToUint8(canvas.toDataURL('image/jpeg', quality));
      }
    };
  }

  /* ==================== 4. DOWNLOAD / CLIPBOARD / SHARE HELPERS ==================== */
  function triggerBlobDownload(blob, fileName) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }

  async function copyTextWithFallback(text) {
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(text);
        return { ok: true, method: 'clipboard_api' };
      } catch (e) {
        // fall through to textarea fallback
      }
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '-9999px';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      ta.setSelectionRange(0, text.length);
      const ok = document.execCommand('copy');
      ta.remove();
      return { ok: !!ok, method: 'exec_command' };
    } catch (e) {
      return { ok: false, error: e.message || String(e) };
    }
  }

  async function generateReceiptPdfBlob(bill, settings, lang) {
    const rendered = renderReceiptCanvas(bill, settings, lang, { scale: 2, width: 420 });
    const jpegBytes = rendered.toJpegBytes(0.92);
    const pdfBytes = wrapJpegInPdf(jpegBytes, rendered.width, rendered.height, { pageWidthPt: 260, marginPt: 14 });
    return new Blob([pdfBytes], { type: 'application/pdf' });
  }

  async function downloadReceiptPdf(bill, settings, lang) {
    const fileName = `Nanaji_Receipt_${sanitizeFilenamePart(bill && bill.billNo)}.pdf`;
    const blob = await generateReceiptPdfBlob(bill, settings, lang);
    triggerBlobDownload(blob, fileName);
    return { ok: true, fileName, sizeBytes: blob.size };
  }

  async function shareViaOtherApps(bill, settings, lang) {
    const text = formatReceiptText(bill, settings, lang);
    const title = `${(settings && (lang === 'mr' ? settings.shopNameMr : settings.shopNameEn)) || 'Nanaji Snacks Corner'} — Bill ${bill && bill.billNo ? bill.billNo : ''}`.trim();
    if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
      try {
        await navigator.share({ title, text });
        return { ok: true, method: 'web_share' };
      } catch (err) {
        if (err && err.name === 'AbortError') return { ok: false, cancelled: true };
        // fall back to copy
      }
    }
    const cp = await copyTextWithFallback(text);
    return { ok: cp.ok, method: 'copy_fallback', copied: cp.ok };
  }

  async function shareReceiptAsImage(bill, settings, lang) {
    const fileName = `Nanaji_Receipt_${sanitizeFilenamePart(bill && bill.billNo)}.png`;
    const rendered = renderReceiptCanvas(bill, settings, lang, { scale: 2, width: 420 });
    const blob = await rendered.toPngBlob();
    const title = `${(settings && (lang === 'mr' ? settings.shopNameMr : settings.shopNameEn)) || 'Nanaji Snacks Corner'} — ${bill && bill.billNo ? bill.billNo : ''}`;

    if (typeof File === 'function' && typeof navigator !== 'undefined' && typeof navigator.share === 'function' && typeof navigator.canShare === 'function') {
      try {
        const file = new File([blob], fileName, { type: 'image/png' });
        if (navigator.canShare({ files: [file] })) {
          await navigator.share({ title, files: [file] });
          return { ok: true, method: 'web_share_image', fileName, sizeBytes: blob.size };
        }
      } catch (err) {
        if (err && err.name === 'AbortError') return { ok: false, cancelled: true };
        // fall back to download
      }
    }

    triggerBlobDownload(blob, fileName);
    return { ok: true, method: 'download_fallback', fileName, sizeBytes: blob.size };
  }

  function buildWhatsAppUrl(phoneDigits, bill, settings, lang) {
    const text = formatReceiptText(bill, settings, lang);
    return `https://wa.me/${phoneDigits}?text=${encodeURIComponent(text)}`;
  }

  return {
    sanitizeFilenamePart,
    formatReceiptText,
    wrapJpegInPdf,
    dataUrlToUint8,
    renderReceiptCanvas,
    generateReceiptPdfBlob,
    downloadReceiptPdf,
    copyTextWithFallback,
    shareViaOtherApps,
    shareReceiptAsImage,
    buildWhatsAppUrl,
    triggerBlobDownload
  };
});
