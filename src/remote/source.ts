import { SourceItem, SourceProvider } from '../sources';
import { CONNECTION_TYPES } from './connections';
import type { RemoteManager } from './manager';
import { remoteUri } from './uri';

/** The "Servers" group of the Alt+F1 popup: the connections from the settings (F9). */
export class ServersSourceProvider implements SourceProvider {
    readonly id = 'servers';
    readonly label = 'Servers';

    constructor(private readonly remote: RemoteManager) {}

    async getItems(): Promise<SourceItem[]> {
        return this.remote.store.list().map(c => {
            const port = c.port !== CONNECTION_TYPES[c.type].defaultPort ? `:${c.port}` : '';
            return {
                label: c.name,
                description: `${c.user}@${c.host}${port}`,
                uri: remoteUri(c.id, '/'),
                resolve: () => this.remote.home(c.id),
            };
        });
    }
}
