const { formatDecimal } = require('./units');

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const Z_SCORE_90_PERCENT = 1.28;
const BULK_UNITS = new Set(['kg', 'kilogram', 'liter', 'l']);
const ID_QTY_FORMATTER = new Intl.NumberFormat('id-ID', {
  minimumFractionDigits: 0,
  maximumFractionDigits: 3,
});

function formatQtyId(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) {
    return '0';
  }
  const normalized = Math.abs(num) < 0.0005 ? 0 : Math.round(num * 1000) / 1000;
  return ID_QTY_FORMATTER.format(normalized);
}

function parseUtcDateMs(dateString) {
  const [year, month, day] = String(dateString).split('-').map(Number);
  return Date.UTC(year, month - 1, day);
}

function getWeekdayUtc(dateString) {
  return new Date(parseUtcDateMs(dateString)).getUTCDay();
}

function diffCalendarDays(targetDateStr, pastDateStr) {
  return Math.round((parseUtcDateMs(targetDateStr) - parseUtcDateMs(pastDateStr)) / MS_PER_DAY);
}

function computeMean(values) {
  if (!values.length) {
    return 0;
  }
  return values.reduce((sum, val) => sum + val, 0) / values.length;
}

function computeStdDev(values) {
  if (values.length < 2) {
    return 0;
  }
  const mean = computeMean(values);
  const variance =
    values.reduce((sum, val) => sum + (val - mean) ** 2, 0) / values.length;
  return Math.sqrt(variance);
}

function roundRecommendedBuyQty(rawQty, baseUnit) {
  if (!Number.isFinite(rawQty) || rawQty <= 0) {
    return 0;
  }

  const normalizedUnit = String(baseUnit || '').trim().toLowerCase();
  if (BULK_UNITS.has(normalizedUnit)) {
    return Math.ceil(rawQty * 2) / 2;
  }
  return Math.ceil(rawQty);
}

function computeTrendPercent(history, targetDate) {
  const recent7 = [];
  const prev7 = [];

  for (const row of history) {
    const age = diffCalendarDays(targetDate, row.date);
    const used = Number(row.used_qty) || 0;
    if (age >= 1 && age <= 7) {
      recent7.push(used);
    } else if (age >= 8 && age <= 14) {
      prev7.push(used);
    }
  }

  const recentTotal = recent7.reduce((sum, val) => sum + val, 0);
  const prevTotal = prev7.reduce((sum, val) => sum + val, 0);

  if (prevTotal <= 0) {
    return recentTotal > 0 ? 10 : 0;
  }

  return Math.round(((recentTotal - prevTotal) / prevTotal) * 100);
}

function predictSingleIngredient(ingredient, { targetDate, cycleDays = 1 }) {
  const history = Array.isArray(ingredient.daily_history) ? ingredient.daily_history : [];
  const targetWeekday = getWeekdayUtc(targetDate);

  const sameWeekday4w = [];
  const allUsage8w = [];

  for (const row of history) {
    const used = Math.max(0, Number(row.used_qty) || 0);
    const age = diffCalendarDays(targetDate, row.date);
    if (age >= 1 && age <= 56) {
      allUsage8w.push(used);
      if (age <= 28 && getWeekdayUtc(row.date) === targetWeekday) {
        sameWeekday4w.push(used);
      }
    }
  }

  const activeUsage = allUsage8w.filter((val) => val > 0);
  const minThreshold = Math.max(0, Number(ingredient.min_stock_threshold) || 0);
  const currentStock = Math.max(0, Number(ingredient.current_stock) || 0);
  const expiringSoonQty = Math.max(0, Number(ingredient.expiring_soon_qty) || 0);
  const shelfLifeDays = Math.max(1, Number(ingredient.shelf_life_days) || 3);

  let predictedUsage = 0;
  let methodNote = 'rata-rata hari yang sama 4 minggu';

  if (sameWeekday4w.length > 0 && computeMean(sameWeekday4w) > 0) {
    predictedUsage = computeMean(sameWeekday4w);
  } else if (activeUsage.length > 0) {
    predictedUsage = computeMean(activeUsage);
    methodNote = 'rata-rata pemakaian harian aktif';
  } else if (minThreshold > 0) {
    predictedUsage = minThreshold * 0.25;
    methodNote = 'estimasi awal berbasis batas minimum (histori belum cukup)';
  } else {
    methodNote = 'belum ada histori pemakaian maupun batas minimum';
  }

  const std8w = computeStdDev(allUsage8w);
  const maxSafeCycle = Math.max(1, shelfLifeDays - 1);
  const effectiveCycle = Math.max(1, Math.min(cycleDays, maxSafeCycle));
  const safetyStock = Z_SCORE_90_PERCENT * std8w * Math.sqrt(effectiveCycle);

  const usableStock = Math.max(0, currentStock - expiringSoonQty);
  const requiredStock = Math.max(predictedUsage * effectiveCycle + safetyStock, minThreshold);
  const rawBuyQty = Math.max(0, requiredStock - usableStock);
  const roundedBuyQty = roundRecommendedBuyQty(rawBuyQty, ingredient.base_unit);
  const trendPct = computeTrendPercent(history, targetDate);

  const confidence =
    sameWeekday4w.length >= 3 ? 0.8 : activeUsage.length >= 3 ? 0.68 : 0.5;

  const reasoningParts = [
    `Dihitung memakai fallback statistik (${methodNote})`,
    `perkiraan pemakaian ${formatQtyId(predictedUsage)} ${ingredient.base_unit}`,
  ];

  if (usableStock < minThreshold) {
    reasoningParts.push(
      `stok layak pakai (${formatQtyId(usableStock)} ${ingredient.base_unit}) di bawah batas aman (${formatQtyId(minThreshold)} ${ingredient.base_unit})`,
    );
  } else if (roundedBuyQty === 0) {
    reasoningParts.push('stok layak pakai masih mencukupi');
  }

  return {
    ingredient_id: ingredient.ingredient_id,
    ingredient_name: ingredient.name,
    base_unit: ingredient.base_unit,
    current_stock: formatDecimal(currentStock, 3),
    predicted_usage: formatDecimal(predictedUsage, 3),
    recommended_buy_qty: formatDecimal(roundedBuyQty, 3),
    confidence,
    trend_pct: trendPct,
    reasoning: `${reasoningParts.join('; ')}.`,
  };
}

function buildStatisticalPredictions({ targetDate, ingredients = [], cycleDays = 1 }) {
  const recommendations = ingredients.map((ingredient) =>
    predictSingleIngredient(ingredient, { targetDate, cycleDays }),
  );

  return {
    target_date: targetDate,
    recommendations,
    metadata: {
      model_name: 'ds-statistical-fallback-v1',
      provider: 'express-local',
      model_version: '1.0.0',
    },
  };
}

function buildStatisticalXaiRecap({ targetDate, ingredientId = null, context = {} }) {
  const lowStock = Array.isArray(context.low_stock_ingredients)
    ? context.low_stock_ingredients
    : [];
  const expiringBatches = Array.isArray(context.expiring_batches)
    ? context.expiring_batches
    : [];
  const recentWaste = Array.isArray(context.recent_waste_7d)
    ? context.recent_waste_7d
    : [];
  const predictions = Array.isArray(context.predictions) ? context.predictions : [];

  const filteredPredictions = ingredientId
    ? predictions.filter((item) => item.ingredient_id === ingredientId)
    : predictions;

  const hasAnyData =
    lowStock.length > 0 ||
    expiringBatches.length > 0 ||
    recentWaste.length > 0 ||
    filteredPredictions.length > 0;

  if (!hasAnyData) {
    return {
      executive_summary:
        'Belum terdapat data stok atau prediksi aktif yang cukup untuk menyusun rekap XAI pada tanggal target.',
      budget_overview: {
        total_items_to_buy: 0,
        total_estimated_budget: 0,
        has_unpriced_items: false,
        note: 'Belum ada bahan yang disarankan dibeli pada tanggal target.',
      },
      shopping_bullets: [],
      priority_actions: [],
      explanations: [],
      guardrail_triggered: true,
      guardrail_reason: 'insufficient_context',
      referenced_ingredients: [],
      metadata: {
        model_name: 'xai-statistical-fallback-v1',
        provider: 'express-local',
        prompt_version: 'fallback-v2.0',
      },
    };
  }

  const priorityActions = [];
  const referencedSet = new Set();

  for (const batch of expiringBatches) {
    if (priorityActions.length >= 5) break;
    referencedSet.add(batch.ingredient_name);
    const isExpired = batch.expiry_status === 'EXPIRED';
    priorityActions.push({
      priority: 'high',
      title: isExpired
        ? `Sisihkan batch kedaluwarsa ${batch.ingredient_name}`
        : `Prioritaskan pemakaian ${batch.ingredient_name} (FIFO)`,
      detail: isExpired
        ? `Sisa ${formatQtyId(batch.remaining_qty)} ${batch.base_unit} sudah kedaluwarsa dan wajib dicatat sebagai bahan rusak (wasted).`
        : `Sisa ${formatQtyId(batch.remaining_qty)} ${batch.base_unit} mendekati batas simpan (${batch.remaining_days} hari lagi).`,
      ingredient_id: batch.ingredient_id,
    });
  }

  for (const item of lowStock) {
    if (priorityActions.length >= 5) break;
    referencedSet.add(item.name);
    priorityActions.push({
      priority: 'high',
      title: `Restok ${item.name} di bawah batas aman`,
      detail: `Stok aktif ${formatQtyId(item.current_stock)} ${item.base_unit} di bawah batas minimum ${formatQtyId(item.min_stock_threshold)} ${item.base_unit}.`,
      ingredient_id: item.ingredient_id,
    });
  }

  for (const waste of recentWaste) {
    if (priorityActions.length >= 5) break;
    referencedSet.add(waste.ingredient_name);
    priorityActions.push({
      priority: 'medium',
      title: `Evaluasi susut/rusak ${waste.ingredient_name}`,
      detail: `Tercatat ${formatQtyId(waste.wasted_qty)} ${waste.base_unit} rusak dalam 7 hari terakhir.`,
      ingredient_id: waste.ingredient_id,
    });
  }

  const sortedPredictions = [...filteredPredictions].sort(
    (a, b) => Number(b.recommended_buy_qty) - Number(a.recommended_buy_qty),
  );
  const topPredictions = ingredientId ? sortedPredictions : sortedPredictions.slice(0, 6);

  const explanations = topPredictions.map((pred) => {
    referencedSet.add(pred.ingredient_name);
    const lowItem = lowStock.find((item) => item.ingredient_id === pred.ingredient_id);
    const wasteItem = recentWaste.find((item) => item.ingredient_id === pred.ingredient_id);
    const trendPct = Number(pred.trend_pct) || 0;
    const buyQtyStr = formatDecimal(pred.recommended_buy_qty, 3);
    const buyQtyId = formatQtyId(pred.recommended_buy_qty);
    const usageId = formatQtyId(pred.predicted_usage);

    const factors = [
      {
        factor_name: 'Perkiraan pemakaian harian',
        impact: `${usageId} ${pred.base_unit}`,
        direction: Number(pred.predicted_usage) > 0 ? 'increase' : 'neutral',
        detail: `Estimasi kebutuhan untuk ${targetDate} (tren 7 hari ${trendPct >= 0 ? `+${trendPct}%` : `${trendPct}%`}).`,
      },
    ];

    if (lowItem) {
      factors.push({
        factor_name: 'Stok di bawah batas aman',
        impact: `${formatQtyId(lowItem.current_stock)} / ${formatQtyId(lowItem.min_stock_threshold)} ${lowItem.base_unit}`,
        direction: 'increase',
        detail: `Stok layak berada di bawah ambang minimum ${formatQtyId(lowItem.min_stock_threshold)} ${lowItem.base_unit}.`,
      });
    }

    if (wasteItem) {
      factors.push({
        factor_name: 'Riwayat bahan rusak 7 hari',
        impact: `-${formatQtyId(wasteItem.wasted_qty)} ${wasteItem.base_unit}`,
        direction: 'decrease',
        detail: 'Pertimbangkan ukuran belanja sesuai daya simpan agar tidak terbuang.',
      });
    }

    const narrative =
      Number(pred.recommended_buy_qty) > 0
        ? `Disarankan membeli ${buyQtyId} ${pred.base_unit} ${pred.ingredient_name} untuk ${targetDate} (estimasi pemakaian ${usageId} ${pred.base_unit}).`
        : `Stok ${pred.ingredient_name} saat ini masih aman untuk kebutuhan ${targetDate} (${usageId} ${pred.base_unit}); belum perlu belanja tambahan.`;

    return {
      ingredient_id: pred.ingredient_id,
      ingredient_name: pred.ingredient_name,
      base_unit: pred.base_unit,
      recommended_buy_qty: buyQtyStr,
      narrative,
      factors,
    };
  });

  const buyPredictions = [...filteredPredictions]
    .filter((item) => Number(item.recommended_buy_qty) > 0)
    .sort((a, b) => Number(b.recommended_buy_qty) - Number(a.recommended_buy_qty));

  const shoppingBullets = buyPredictions.map((pred) => {
    referencedSet.add(pred.ingredient_name);
    const buyQty = Number(pred.recommended_buy_qty) || 0;
    const isPriced =
      Boolean(pred.price_available) &&
      pred.unit_cost !== null &&
      pred.unit_cost !== undefined &&
      pred.estimated_subtotal !== null &&
      pred.estimated_subtotal !== undefined;
    const unitCost = isPriced ? Number(pred.unit_cost) : null;
    const subtotal = isPriced ? Number(pred.estimated_subtotal) : null;
    const qtyLabel = formatQtyId(buyQty);
    const pricePart = isPriced
      ? `beli ${qtyLabel} ${pred.base_unit} x ${formatRupiahId(unitCost)}/${pred.base_unit} = ${formatRupiahId(subtotal)}`
      : `beli ${qtyLabel} ${pred.base_unit} (Harga belum tersedia)`;
    const usageLabel = formatQtyId(pred.predicted_usage);

    return {
      ingredient_id: pred.ingredient_id,
      ingredient_name: pred.ingredient_name,
      recommended_buy_qty: buyQty,
      base_unit: pred.base_unit,
      unit_cost: unitCost,
      estimated_subtotal: subtotal,
      price_available: isPriced,
      bullet_text: `${pred.ingredient_name}: ${pricePart} — perkiraan pemakaian ${usageLabel} ${pred.base_unit}.`,
    };
  });

  const ctxBudget = !ingredientId && context.budget_summary ? context.budget_summary : null;
  const pricedBullets = shoppingBullets.filter((item) => item.price_available);
  const unpricedCount = ctxBudget
    ? Number(ctxBudget.unpriced_items_count) || 0
    : shoppingBullets.length - pricedBullets.length;
  const totalBudget = ctxBudget
    ? Number(ctxBudget.total_estimated_budget) || 0
    : Math.round(pricedBullets.reduce((sum, item) => sum + (item.estimated_subtotal || 0), 0) * 100) /
      100;
  const hasUnpricedItems = ctxBudget ? Boolean(ctxBudget.has_unpriced_items) : unpricedCount > 0;
  const toBuyCount = ctxBudget ? Number(ctxBudget.total_items_to_buy) || 0 : buyPredictions.length;
  const budgetNote =
    toBuyCount === 0
      ? 'Tidak ada bahan yang perlu dibeli untuk tanggal target.'
      : hasUnpricedItems
        ? `Estimasi anggaran parsial ${formatRupiahId(totalBudget)} untuk ${pricedBullets.length} bahan; ${unpricedCount} bahan belum memiliki harga acuan.`
        : 'Estimasi anggaran dihitung dari harga satuan acuan bahan baku.';

  const expiringCount = expiringBatches.length;

  const summarySentences = [
    toBuyCount > 0
      ? `Terdapat ${toBuyCount} bahan yang disarankan dibeli untuk ${targetDate}${totalBudget > 0 ? ` dengan estimasi anggaran ${hasUnpricedItems ? 'parsial ' : ''}${formatRupiahId(totalBudget)}` : ''}.`
      : `Seluruh bahan yang dipantau masih mencukupi untuk ${targetDate}.`,
  ];

  if (expiringCount > 0) {
    summarySentences.push(
      `Perhatikan ${expiringCount} batch yang mendekati atau melewati batas simpan sesuai aturan FIFO.`,
    );
  }
  if (lowStock.length > 0) {
    summarySentences.push(`${lowStock.length} bahan sedang berada di bawah batas aman minimum.`);
  }

  return {
    executive_summary: summarySentences.join(' '),
    budget_overview: {
      total_items_to_buy: toBuyCount,
      total_estimated_budget: totalBudget,
      has_unpriced_items: hasUnpricedItems,
      note: budgetNote,
    },
    shopping_bullets: shoppingBullets,
    priority_actions: priorityActions,
    explanations,
    guardrail_triggered: false,
    guardrail_reason: null,
    referenced_ingredients: [...referencedSet].sort(),
    metadata: {
      model_name: 'xai-statistical-fallback-v1',
      provider: 'express-local',
      prompt_version: 'fallback-v2.0',
    },
  };
}

function evaluateXaiGuardrail({ aiResponse, allowedIngredientNames = [], hasContextData = true }) {
  if (!hasContextData) {
    return {
      ...aiResponse,
      guardrail_triggered: true,
      guardrail_reason: 'insufficient_context',
    };
  }

  const allowedSet = new Set(
    allowedIngredientNames.map((name) => String(name || '').trim().toLowerCase()).filter(Boolean),
  );

  const explanations = Array.isArray(aiResponse?.explanations) ? aiResponse.explanations : [];
  const shoppingBullets = Array.isArray(aiResponse?.shopping_bullets)
    ? aiResponse.shopping_bullets
    : null;
  const referenced = Array.isArray(aiResponse?.referenced_ingredients)
    ? aiResponse.referenced_ingredients
    : [];

  let ungroundedFound = false;

  const groundedExplanations = explanations.filter((item) => {
    const key = String(item?.ingredient_name || '').trim().toLowerCase();
    if (!key || !allowedSet.has(key)) {
      ungroundedFound = true;
      return false;
    }
    return true;
  });

  const groundedBullets = shoppingBullets
    ? shoppingBullets.filter((item) => {
        const key = String(item?.ingredient_name || '').trim().toLowerCase();
        if (!key || !allowedSet.has(key)) {
          ungroundedFound = true;
          return false;
        }
        return true;
      })
    : null;

  const groundedReferenced = referenced.filter((name) => {
    const key = String(name || '').trim().toLowerCase();
    if (!key || !allowedSet.has(key)) {
      ungroundedFound = true;
      return false;
    }
    return true;
  });

  const triggered = Boolean(aiResponse?.guardrail_triggered) || ungroundedFound;
  const reason = ungroundedFound
    ? 'ungrounded_claim'
    : aiResponse?.guardrail_reason || null;

  return {
    ...aiResponse,
    ...(groundedBullets !== null ? { shopping_bullets: groundedBullets } : {}),
    explanations: groundedExplanations,
    referenced_ingredients: groundedReferenced,
    guardrail_triggered: triggered,
    guardrail_reason: triggered ? reason : null,
  };
}

const ID_MONTHS = [
  'Januari',
  'Februari',
  'Maret',
  'April',
  'Mei',
  'Juni',
  'Juli',
  'Agustus',
  'September',
  'Oktober',
  'November',
  'Desember',
];

function formatRupiahId(amount) {
  const value = Number(amount) || 0;
  const neg = value < 0;
  const rounded = Math.round(Math.abs(value) * 100) / 100;
  const whole = Math.floor(rounded);
  const cents = Math.round((rounded - whole) * 100);
  const wholeStr = new Intl.NumberFormat('id-ID').format(whole);
  const body = cents > 0 ? `Rp${wholeStr},${String(cents).padStart(2, '0')}` : `Rp${wholeStr}`;
  return neg ? `-${body}` : body;
}

function formatDateId(dateStr) {
  const [year, month, day] = String(dateStr).split('-').map(Number);
  const monthName = ID_MONTHS[(month || 1) - 1] || '';
  return `${day} ${monthName} ${year}`;
}

function formatPctId(value, signed = false) {
  const num = Number(value) || 0;
  const sign = signed && num > 0 ? '+' : num < 0 ? '-' : '';
  const body = Math.abs(num).toFixed(2).replace(/\.?0+$/, '').replace('.', ',');
  return `${sign}${body}%`;
}

function directionFromDelta(deltaPct) {
  if (deltaPct === null || deltaPct === undefined || Math.abs(Number(deltaPct)) < 0.01) {
    return 'flat';
  }
  return Number(deltaPct) > 0 ? 'up' : 'down';
}

function buildStatisticalXaiFinance({ targetDate, context = {} }) {
  const ds = context.daily_summary || {};
  const b7 = context.baseline_7d || {};
  const totalIncome = Number(ds.total_income) || 0;
  const totalExpense = Number(ds.total_expense) || 0;
  const netCashflow = Number(ds.net_cashflow) || 0;
  const incomeTx = Number(ds.income_tx_count) || 0;
  const expenseTx = Number(ds.expense_tx_count) || 0;
  const activeDays = Number(b7.active_days_count) || 0;
  const dateLabel = formatDateId(targetDate);

  if (incomeTx === 0 && expenseTx === 0) {
    return {
      target_date: targetDate,
      headline: `Belum ada transaksi keuangan yang tercatat pada ${dateLabel}.`,
      staff_report_summary:
        `Pada ${dateLabel} belum terdapat pemasukan maupun pengeluaran di catatan keuangan, sehingga ringkasan tren harian belum dapat disusun.`,
      highlights: [],
      notes_for_owner: [
        'Catat transaksi kasir, pemasukan manual, atau pengeluaran pada tanggal target agar laporan harian dapat dianalisis.',
      ],
      data_status: 'empty',
      guardrail_triggered: true,
      guardrail_reason: 'insufficient_context',
      metadata: {
        model_name: 'xai-finance-statistical-fallback-v1',
        provider: 'express-local',
        prompt_version: 'fallback-finance-v1.0',
      },
    };
  }

  const isSparse = activeDays < 2;
  const dataStatus = isSparse ? 'sparse' : 'sufficient';
  const netLabel = netCashflow > 0 ? 'surplus' : netCashflow < 0 ? 'defisit' : 'impas';
  const incomeCategories = Array.isArray(ds.income_by_category) ? ds.income_by_category : [];
  const expenseCategories = Array.isArray(ds.expense_by_category) ? ds.expense_by_category : [];
  const paymentMethods = Array.isArray(ds.by_payment_method) ? ds.by_payment_method : [];

  const topIncomeCat = incomeCategories[0];
  const topExpenseCat = expenseCategories[0];
  const topIncomePm = paymentMethods.find((item) => item.type === 'income');
  const topExpensePm = paymentMethods.find((item) => item.type === 'expense');

  const incomeCmp =
    isSparse || b7.income_delta_pct === null || b7.income_delta_pct === undefined
      ? 'Histori pembanding 7 hari belum memadai'
      : `${formatPctId(b7.income_delta_pct, true)} vs rata-rata 7 hari (${formatRupiahId(b7.avg_daily_income)}/hari)`;
  const expenseCmp =
    isSparse || b7.expense_delta_pct === null || b7.expense_delta_pct === undefined
      ? 'Histori pembanding 7 hari belum memadai'
      : `${formatPctId(b7.expense_delta_pct, true)} vs rata-rata 7 hari (${formatRupiahId(b7.avg_daily_expense)}/hari)`;

  let incomeDetail = `Tercatat ${incomeTx} transaksi pemasukan`;
  if (topIncomeCat) {
    incomeDetail += `, didominasi kategori ${topIncomeCat.category} (${formatRupiahId(topIncomeCat.amount)}, ${formatPctId(topIncomeCat.share_pct)})`;
  }
  if (topIncomePm) {
    incomeDetail += ` dengan metode utama ${topIncomePm.payment_method} (${formatPctId(topIncomePm.share_pct)})`;
  }
  incomeDetail += '.';

  let expenseDetail = `Tercatat ${expenseTx} transaksi pengeluaran`;
  if (topExpenseCat) {
    expenseDetail += `, terbesar pada kategori ${topExpenseCat.category} (${formatRupiahId(topExpenseCat.amount)}, ${formatPctId(topExpenseCat.share_pct)})`;
  }
  if (topExpensePm) {
    expenseDetail += ` melalui ${topExpensePm.payment_method}`;
  }
  expenseDetail += '.';

  const highlights = [
    {
      topic: 'income',
      label: 'Pemasukan Harian',
      value_formatted: formatRupiahId(totalIncome),
      comparison_to_7d: incomeCmp,
      direction: isSparse ? 'flat' : directionFromDelta(b7.income_delta_pct),
      detail: incomeDetail,
    },
    {
      topic: 'expense',
      label: 'Pengeluaran Harian',
      value_formatted: formatRupiahId(totalExpense),
      comparison_to_7d: expenseCmp,
      direction: isSparse ? 'flat' : directionFromDelta(b7.expense_delta_pct),
      detail: expenseDetail,
    },
  ];

  const notes = [];
  let headline;
  if (isSparse) {
    headline = `Arus kas ${dateLabel} tercatat ${netLabel} ${formatRupiahId(netCashflow)} (pembanding 7 hari belum memadai).`;
    notes.push(
      `Data pembanding 7 hari baru tersedia ${activeDays} hari aktif, sehingga perbandingan tren mingguan belum ditampilkan.`,
    );
  } else {
    const netDeltaText =
      b7.net_delta_pct === null || b7.net_delta_pct === undefined
        ? 'belum memiliki pembanding arus kas 7 hari'
        : `${formatPctId(Math.abs(b7.net_delta_pct))} ${Number(b7.net_delta_pct) >= 0 ? 'lebih tinggi' : 'lebih rendah'} dibanding rata-rata 7 hari terakhir`;
    headline = `Arus kas harian ${netLabel} ${formatRupiahId(netCashflow)}, ${netDeltaText}.`;
    if (topIncomePm) {
      notes.push(
        `Metode penerimaan terbesar hari ini adalah ${topIncomePm.payment_method} sebesar ${formatRupiahId(topIncomePm.amount)} (${formatPctId(topIncomePm.share_pct)}).`,
      );
    }
    if (topExpenseCat) {
      notes.push(
        `Pos pengeluaran terbesar berasal dari ${topExpenseCat.category} sebesar ${formatRupiahId(topExpenseCat.amount)} (${formatPctId(topExpenseCat.share_pct)}).`,
      );
    }
    if (notes.length === 0) {
      notes.push('Seluruh transaksi harian sudah dirangkum sesuai catatan keuangan.');
    }
  }

  return {
    target_date: targetDate,
    headline,
    staff_report_summary:
      `Laporan keuangan ${dateLabel} mencatat total pemasukan ${formatRupiahId(totalIncome)} ` +
      `dari ${incomeTx} transaksi dan pengeluaran ${formatRupiahId(totalExpense)} ` +
      `dari ${expenseTx} transaksi, dengan arus kas bersih ${formatRupiahId(netCashflow)}.`,
    highlights,
    notes_for_owner: notes,
    data_status: dataStatus,
    guardrail_triggered: isSparse,
    guardrail_reason: isSparse ? 'insufficient_context' : null,
    metadata: {
      model_name: 'xai-finance-statistical-fallback-v1',
      provider: 'express-local',
      prompt_version: 'fallback-finance-v1.0',
    },
  };
}

function evaluateFinanceXaiGuardrail({ aiResponse }) {
  const hasEmoji = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
  const serialized = JSON.stringify(aiResponse || {});
  const emojiFound = hasEmoji.test(serialized);

  return {
    target_date: aiResponse?.target_date || null,
    headline: String(aiResponse?.headline || ''),
    staff_report_summary: String(aiResponse?.staff_report_summary || ''),
    highlights: Array.isArray(aiResponse?.highlights) ? aiResponse.highlights : [],
    notes_for_owner: Array.isArray(aiResponse?.notes_for_owner) ? aiResponse.notes_for_owner : [],
    data_status: aiResponse?.data_status || 'sufficient',
    guardrail_triggered: Boolean(aiResponse?.guardrail_triggered) || emojiFound,
    guardrail_reason: emojiFound
      ? 'out_of_domain'
      : aiResponse?.guardrail_reason || null,
  };
}

module.exports = {
  formatQtyId,
  roundRecommendedBuyQty,
  buildStatisticalPredictions,
  buildStatisticalXaiRecap,
  evaluateXaiGuardrail,
  buildStatisticalXaiFinance,
  evaluateFinanceXaiGuardrail,
};