// Shared receipt validation; this verifier ships publicly, issuance is Cloud-only.
import { DOOR_ACT_RECEIPT_VERSION } from './protocols.mjs';
import { isPinnedMandateCurrency } from './mandate-currencies.mjs';
const hash = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
export function validDoorActClaims(c) {
    const d = c.door, m = c.msn;
    if (c.ver !== DOOR_ACT_RECEIPT_VERSION || !object(c.auth) || Object.keys(c.auth).join() !== 'kind' || c.auth.kind !== 'door_act' ||
        ['vjti', 'end'].some(k => k in c) || c.prov !== 'door' || c.mdl !== null || c.cls !== 'door' || c.cost !== 0 || !object(c.use) || c.use.in !== 0 || c.use.out !== 0 || !object(c.res) || c.res.status !== (m?.d==='in'?'counted':'outside') || c.res.http !== 200 ||
        typeof c.sub !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(c.sub) || typeof c.agid !== 'string' || !c.agid || typeof c.jti !== 'string' || !c.jti || !Number.isSafeInteger(c.iat) ||
        !object(m) || typeof m.id !== 'string' || !hash(m.h) || !['in', 'out'].includes(m.d) ||
        !object(d) || d.kind !== 'special' || !['read', 'create', 'buy', 'send_message', 'sign_up'].includes(d.act) ||
        (m.d==='in' ? !Number.isSafeInteger(d.clause) || d.clause < 0 || d.reason!==undefined : (d.clause!==null && (!Number.isSafeInteger(d.clause)||d.clause<0)) || typeof d.reason!=='string' || !/^[a-z_]{1,64}$/.test(d.reason)) || !Number.isSafeInteger(d.at) || d.at < 0 || !hash(d.signature_hash) || !hash(d.claimed) || !hash(d.current))
        return false;
    try {
        const u = new URL(d.where);
        if (u.protocol !== 'https:' || u.origin !== d.where || u.username || u.password)
            return false;
    }
    catch {
        return false;
    }
    if (d.amount !== undefined && (!object(d.amount) || Object.keys(d.amount).sort().join() !== 'currency,value' || !Number.isSafeInteger(d.amount.value) || d.amount.value < 0 || !isPinnedMandateCurrency(d.amount.currency)))
        return false;
    return true;
}
