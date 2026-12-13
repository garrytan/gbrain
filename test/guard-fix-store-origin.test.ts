import {test,expect} from 'bun:test';
import {markStoreOrigin,isStoreOriginError} from '../src/core/engine-capability-refusal.ts';

test('store origin tracking preserves frozen error identity, prototype, every own descriptor and message',()=>{
 for(const value of [Object.freeze(Object.assign(new Error('frozen store error'),{code:'invalid_state'})), Object.preventExtensions(new Error('non-extensible store error'))]){
  const descriptors=Object.getOwnPropertyDescriptors(value),keys=Reflect.ownKeys(value),proto=Object.getPrototypeOf(value);
  expect(isStoreOriginError(value)).toBe(false);
  expect(markStoreOrigin(value)).toBe(value);
  expect(isStoreOriginError(value)).toBe(true);
  expect(Object.getOwnPropertyDescriptors(value)).toEqual(descriptors);
  expect(Reflect.ownKeys(value)).toEqual(keys);expect(Object.getPrototypeOf(value)).toBe(proto);
  expect(isStoreOriginError(Object.create(value))).toBe(false);
 }
 for(const value of [null,undefined,0,'error']){expect(markStoreOrigin(value)).toBe(value);expect(isStoreOriginError(value)).toBe(false);}
});
