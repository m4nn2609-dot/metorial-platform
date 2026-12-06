import type { Schema, WireValue } from '@metorial/secure-scripting';

export type ScriptSchemaNode<T = WireValue> = {
  readonly schema: Schema;
  readonly _type?: T;
};

export type InferScriptSchema<TNode> =
  TNode extends ScriptSchemaNode<infer TValue> ? TValue : never;

export type InferScriptArgs<TArgs extends readonly ScriptSchemaNode<any>[]> = {
  [K in keyof TArgs]: InferScriptSchema<TArgs[K]>;
};

let node = <T>(schema: Schema): ScriptSchemaNode<T> => ({ schema });

export let s = {
  json: (): ScriptSchemaNode<WireValue> => node<WireValue>('json'),
  null: (): ScriptSchemaNode<null> => node<null>('null'),
  boolean: (): ScriptSchemaNode<boolean> => node<boolean>('boolean'),
  number: (): ScriptSchemaNode<number> => node<number>('number'),
  string: (): ScriptSchemaNode<string> => node<string>('string'),
  array: <TItem extends ScriptSchemaNode<any>>(
    items: TItem
  ): ScriptSchemaNode<InferScriptSchema<TItem>[]> =>
    node<InferScriptSchema<TItem>[]>({
      type: 'array',
      items: items.schema
    }),
  object: <TFields extends Readonly<Record<string, ScriptSchemaNode<any>>>>(
    fields: TFields
  ): ScriptSchemaNode<{ [K in keyof TFields]: InferScriptSchema<TFields[K]> }> => {
    let compiledFields: Record<string, Schema> = {};
    for (let [key, field] of Object.entries(fields)) {
      compiledFields[key] = field.schema;
    }

    return node<{ [K in keyof TFields]: InferScriptSchema<TFields[K]> }>({
      type: 'object',
      fields: compiledFields
    });
  }
};

export let toWireSchema = (schemaNode: ScriptSchemaNode<any>): Schema => schemaNode.schema;
