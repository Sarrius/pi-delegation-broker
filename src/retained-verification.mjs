import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { ControllerEvidenceStore } from './evidence.mjs';
import { ControllerVerificationAuthority } from './verification-authority.mjs';

/** Read retained controller receipts after restart; never import child attestations. */
export function createRetainedResultVerifier(stateRoot, currentNamespace, currentAuthority) {
 const prior = new Map();
 return node => {
  const proof=node?.result?.controllerVerification;
  if(node?.result?.status!=='completed' || proof?.receipt?.status!=='accepted' || !proof.binding) return false;
  try {
   let authority=currentAuthority();
   if(proof.namespace && proof.namespace!==currentNamespace) {
    if(!/^[0-9a-f]{16}$/.test(proof.namespace))return false;
    authority=prior.get(proof.namespace);
    if(!authority){
     const controllers=realpathSync(join(stateRoot,'controllers'));
     const root=join(controllers,proof.namespace,'verification-evidence');
     if(!existsSync(root) || realpathSync(root)!==root || !existsSync(join(root,'entries')) || !existsSync(join(root,'objects')))return false;
     authority=new ControllerVerificationAuthority({evidenceStore:new ControllerEvidenceStore({root})});
     if(prior.size>=64)prior.clear();prior.set(proof.namespace,authority);
    }
   }
   return authority?.verify(proof.receipt,proof.binding)===true;
  }catch{return false;}
 };
}
