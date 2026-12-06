import { ScriptFault } from '../common/faults';
import type { ClassMember } from '../language/ast';
import type { ClassMemberSlot, GuestClass, GuestInstance, Routine, Scope } from './model';
import { Meter } from './values/meter';
import type { Value } from './values/value';

export let guestClass = (value: Value): GuestClass | null =>
  typeof value === 'object' && value?.kind === 'classDescriptor' ? value : null;

export let guestInstance = (value: Value): GuestInstance | null =>
  typeof value === 'object' && value?.kind === 'instance' ? value : null;

export class Classes {
  private descriptors = 0;
  private instances = 0;

  constructor(private readonly meter: Meter) {}

  define = (
    parent: GuestClass | null,
    members: readonly ClassMember[],
    scope: Scope
  ): GuestClass => {
    let limits = this.meter.limits;
    let depth = (parent?.depth ?? 0) + 1;
    if (depth > limits.inheritanceDepth)
      throw new ScriptFault('depth', 'Inheritance depth exceeded');
    if (this.descriptors >= limits.classes || members.length > limits.classMembers) {
      throw new ScriptFault('memory', 'Class declaration limit exceeded');
    }

    let totalMembers = members.length;
    for (let cursor = parent; cursor !== null; cursor = cursor.parent) {
      this.meter.charge();
      totalMembers +=
        cursor.members.size + cursor.privateFields.size + cursor.staticMethods.size;
    }
    if (totalMembers > limits.classMembers)
      throw new ScriptFault('memory', 'Inherited member limit exceeded');

    this.descriptors++;
    this.meter.allocate(320 + members.length * 164);
    let descriptor: GuestClass = {
      kind: 'classDescriptor',
      parent,
      depth,
      scope,
      constructorRoutine: null,
      members: new Map(),
      privateFields: new Map(),
      fieldsInOrder: [],
      staticMethods: new Map()
    };

    for (let member of members) {
      this.meter.charge(1 + member.name.length);
      if (member.kind === 'field' && member.private) {
        if (descriptor.privateFields.has(member.name)) throw this.collision();
        let field = { initializer: member.value };
        descriptor.privateFields.set(member.name, field);
        descriptor.fieldsInOrder.push(field);
        continue;
      }

      if (member.kind === 'constructor') {
        if (descriptor.constructorRoutine !== null) throw this.collision();
        descriptor.constructorRoutine = { params: member.params, body: member.body };
        continue;
      }

      if (member.kind !== 'field' && member.static) {
        if (member.kind !== 'method' || descriptor.staticMethods.has(member.name))
          throw this.collision();
        descriptor.staticMethods.set(member.name, {
          params: member.params,
          body: member.body
        });
        continue;
      }

      let kind =
        member.kind === 'method' ? 'method' : member.kind === 'field' ? 'field' : 'accessor';
      let inherited = this.member(parent, member.name);
      let own = descriptor.members.get(member.name);

      if (inherited !== null && (kind === 'field' || kind !== inherited.slot.kind))
        throw this.collision();
      if (own !== undefined && (own.kind !== 'accessor' || kind !== 'accessor'))
        throw this.collision();

      if (member.kind === 'field') {
        let field = { initializer: member.value };
        descriptor.members.set(member.name, { kind: 'field', field });
        descriptor.fieldsInOrder.push(field);
      } else if (member.kind === 'method') {
        descriptor.members.set(member.name, {
          kind: 'method',
          routine: { params: member.params, body: member.body }
        });
      } else {
        let slot =
          own?.kind === 'accessor'
            ? own
            : ({ kind: 'accessor', get: null, set: null } satisfies ClassMemberSlot);
        let routine = { params: member.params, body: member.body };

        if (member.kind === 'get') {
          if (slot.get !== null) throw this.collision();
          slot.get = routine;
        } else {
          if (slot.set !== null) throw this.collision();
          slot.set = routine;
        }

        descriptor.members.set(member.name, slot);
      }
    }

    return descriptor;
  };

  instance = (descriptor: GuestClass): GuestInstance => {
    if (this.instances >= this.meter.limits.instances)
      throw new ScriptFault('memory', 'Instance limit exceeded');

    this.instances++;
    this.meter.charge();
    this.meter.allocate(128);

    return {
      kind: 'instance',
      descriptor,
      ready: false,
      fields: new Map(),
      parents: new Map()
    };
  };

  member = (
    descriptor: GuestClass | null,
    name: string
  ): { owner: GuestClass; slot: ClassMemberSlot } | null => {
    for (let owner = descriptor; owner !== null; owner = owner.parent) {
      this.meter.charge(1 + name.length);
      let slot = owner.members.get(name);

      if (slot !== undefined) {
        this.meter.allocate(40);
        return { owner, slot };
      }
    }

    return null;
  };

  staticMethod = (
    descriptor: GuestClass | null,
    name: string
  ): { owner: GuestClass; routine: Routine } | null => {
    for (let owner = descriptor; owner !== null; owner = owner.parent) {
      this.meter.charge(1 + name.length);
      let routine = owner.staticMethods.get(name);

      if (routine !== undefined) {
        this.meter.allocate(40);
        return { owner, routine };
      }
    }

    return null;
  };

  hasBrand = (value: GuestInstance, descriptor: GuestClass): boolean => {
    for (
      let candidate: GuestClass | null = value.descriptor;
      candidate !== null;
      candidate = candidate.parent
    ) {
      this.meter.charge();
      if (candidate === descriptor) return true;
    }

    return false;
  };

  private collision = () =>
    new ScriptFault('invalid_operation', 'Conflicting class member declaration');
}
