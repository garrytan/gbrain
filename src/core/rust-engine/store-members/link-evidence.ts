import type {RelationshipKey,RelationshipEvidence} from '../../link-relationships.ts';
import {privatePagesFilterFragment} from '../../search/private-visibility.ts';
import {refuseUnmodelledLineage,storePageTextPolicy} from './private-provenance.ts';
import {storeCall,type StoreMember} from './common.ts';
export const readLinkRelationshipEvidence:StoreMember<[keys:readonly RelationshipKey[]],RelationshipEvidence>=async(brain,keys)=>{const originPolicy=storePageTextPolicy('readLinkRelationshipEvidence',()=>privatePagesFilterFragment('p'));await refuseUnmodelledLineage(brain,'readLinkRelationshipEvidence',originPolicy);return storeCall({member:'readLinkRelationshipEvidence'},()=>brain.readLinkRelationshipEvidence({keys:[...keys],originPolicy}));};
