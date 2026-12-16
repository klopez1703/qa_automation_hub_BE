module.exports = async function mapInBatches(items, size, callback) {
  const mapped = [];
  for (let i = 0; i < items.length; i += size) {
    const batch = items.slice(i, i + size);
    mapped.push(...await Promise.all(batch.map(callback)));
  }
  return mapped;
};
