import type { PassStore } from "../pq-visa-client.mjs";
export interface DoorSigningInput { targetUri:string; method:string; act:'read'|'create'|'buy'|'send_message'|'sign_up'; amount?:{value:number;currency:string}; commit:boolean; body?:string }
export function createDoorSigningPath(options:{gateway:string;passportId:string;passportSecret:string;fetch?:typeof fetch;passStore?:PassStore;rootThumbprint?:string}):(input:DoorSigningInput)=>Promise<{request:{method:string;targetUri:string;headers:Record<string,string>;body?:string};check:Record<string,unknown>}>;
