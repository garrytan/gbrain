import type {RelationshipKey,RelationshipEvidence} from '../../link-relationships.ts';
import {privatePagesFilterFragment} from '../../search/private-visibility.ts';
import {pagePolicyFlags} from './private-provenance.ts';
import {storeCall,type StoreMember} from './common.ts';
export const readLinkRelationshipEvidence:StoreMember<[keys:readonly RelationshipKey[]],RelationshipEvidence>=(brain,keys)=>storeCall({member:'readLinkRelationshipEvidence'},()=>brain.readLinkRelationshipEvidence({keys:[...keys],originPolicy:pagePolicyFlags('readLinkRelationshipEvidence',privatePagesFilterFragment('p'))}));
