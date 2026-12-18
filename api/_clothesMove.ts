// Validate every selected revision before changing any city. Receipts make retries safe.
export const MOVE_CLOTHES = `
local receipt = redis.call('GET', KEYS[2])
if receipt then
  local previous = cjson.decode(receipt)
  if previous.signature ~= ARGV[4] then return {-3, ''} end
  return {1, cjson.encode(previous.value)}
end
local items = {}
for _, check in ipairs(cjson.decode(ARGV[1])) do
  local raw = redis.call('HGET', KEYS[1], check.id)
  if not raw then return {0, ''} end
  local item = cjson.decode(raw)
  if item.deleted or item.status == '已丢弃' or item.revision ~= check.revision then return {0, ''} end
  item.revision = ARGV[3]
  local city = cjson.decode(ARGV[2])
  if city == cjson.null then item.storageCity = nil else item.storageCity = city end
  table.insert(items, item)
end
for _, item in ipairs(items) do redis.call('HSET', KEYS[1], item.id, cjson.encode(item)) end
local value = {items=items}
redis.call('SET', KEYS[2], cjson.encode({signature=ARGV[4], value=value}), 'EX', 2592000)
return {1, cjson.encode(value)}
`;
