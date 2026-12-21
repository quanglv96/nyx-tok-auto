// FEAT-029 BR-1, BR-3: bảng 24 giờ của "Lịch tổng trong ngày" — mỗi giờ ghi tên mọi lịch đang bật đã tick giờ đó.
// grids: [{name, enabled, hours: [0..23]}] → 24 mảng tên (CommonJS để renderer require và test import được)
function dayOverview(grids) {
    const rows = Array.from({length: 24}, () => []);
    for (const g of grids) {
        if (g.enabled) g.hours.forEach(h => rows[h].push(g.name));
    }
    return rows;
}

module.exports = {dayOverview};
