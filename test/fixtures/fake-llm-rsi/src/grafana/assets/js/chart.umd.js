// 测试替身：Chart.js 资产（仅结构占位，保证内联与离线断言可测）
window.Chart = function ChartStub() {
  return {};
};
