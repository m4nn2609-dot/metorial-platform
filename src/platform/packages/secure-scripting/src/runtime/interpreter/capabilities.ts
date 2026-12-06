import { externalErrorBytes, ExternalRejection } from '../../capabilities/failures';
import { ScriptFault } from '../../common/faults';
import type { Value } from '../values/value';
import { ConstructionRuntime } from './construction';
import { FatalBoundaryFault, GuestThrow } from './control';

export abstract class CapabilityRuntime extends ConstructionRuntime {
  protected external = async (name: string, args: Value[]): Promise<Value> => {
    this.meter.charge();
    let limits = this.options.limits;
    if (this.externalCalls >= limits.externalCalls) {
      throw new ScriptFault('external_limit', 'External call limit exceeded');
    }

    this.meter.charge(this.options.capabilityFuel?.get(name) ?? 1);
    let payload = this.values.encodeArguments(
      args,
      Math.min(limits.externalArgumentBytes, limits.externalTotalBytes - this.externalBytes),
      'external_limit'
    );
    this.meter.allocate(128 + payload.byteLength);
    this.options.checkpoint();

    this.externalCalls++;
    this.externalBytes += payload.byteLength;
    let before = performance.now();
    let response: Uint8Array;
    try {
      response = await this.options.invoke(name, payload);
    } catch (error) {
      this.options.checkpoint();
      if (error instanceof ExternalRejection) {
        this.meter.charge(32 + error.code.length + error.publicMessage.length);
        this.meter.allocate(128 + 2 * (error.code.length + error.publicMessage.length));
        let bytes = externalErrorBytes(error.code, error.publicMessage);
        if (
          bytes > limits.externalResponseBytes ||
          bytes > limits.externalTotalBytes - this.externalBytes
        ) {
          throw new ScriptFault('external_limit', 'Cumulative external byte limit exceeded');
        }

        this.externalBytes += bytes;
        let guest = this.errorValue('ExternalError', error.publicMessage, error.code);
        this.meter.allocate(48);

        throw new GuestThrow(guest, 'capability');
      }
      if (error instanceof ScriptFault)
        throw new FatalBoundaryFault(
          error.code,
          error.code === 'permission' ? 'Capability denied' : 'External call failed',
          undefined,
          undefined,
          'capability'
        );
      throw new ScriptFault('internal', 'Interpreter failure');
    } finally {
      this.waitingMs += performance.now() - before;
    }

    this.options.checkpoint();
    if (response.byteLength > limits.externalTotalBytes - this.externalBytes) {
      throw new ScriptFault('external_limit', 'Cumulative external byte limit exceeded');
    }

    this.externalBytes += response.byteLength;
    return this.values.decode(response, limits.externalResponseBytes, 'external_response');
  };
}
