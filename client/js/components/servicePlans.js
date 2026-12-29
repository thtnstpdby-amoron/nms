// Service plans: how a price and a speed are written.

export function money(amount, currency = 'IDR') {
    const digits = Number.isInteger(Number(amount)) ? 0 : 2;
    return new Intl.NumberFormat(currency === 'IDR' ? 'id-ID' : undefined, { style: 'currency', currency, minimumFractionDigits: digits, maximumFractionDigits: digits }).format(amount);
}

export function planSpeed(plan) {
    if (plan.downloadMbps == null && plan.uploadMbps == null) return '';
    return `${plan.downloadMbps ?? '–'} / ${plan.uploadMbps ?? '–'} Mbps`;
}
