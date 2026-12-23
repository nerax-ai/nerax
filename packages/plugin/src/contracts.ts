/** Pure wire-contract checks for browser clients; no plugin host or storage runtime. */
export { isJsonValue, validateSchemaDefinition, type JsonObject, type JsonValue } from './contract/schema';
export { isValidPluginId } from './contract/plugin-id';
export { ManagerAuthorizationError } from './manager/types';
