// Minimal typings for parts of the proposed `chatProvider` API that ProxyHub uses.
// See https://github.com/microsoft/vscode/blob/main/src/vscode-dts/vscode.proposed.chatProvider.d.ts
//
// The extension host forwards `configurationSchema` and `modelConfiguration` without
// checking whether the proposal is enabled, so these work in stable VS Code. Older builds
// ignore the schema, and `modelConfiguration` is undefined there.

declare module "vscode" {
    export type LanguageModelConfigurationSchema = {
        readonly properties?: {
            readonly [key: string]: Record<string, unknown> & {
                /** Labels shown instead of the raw enum values; same length and order as `enum`. */
                readonly enumItemLabels?: string[];
                /** `'navigation'` shows the property as a primary action in the model picker. */
                readonly group?: string;
            };
        };
    };

    export interface LanguageModelChatInformation {
        /** JSON schema for per-model options; users pick values in the model picker. */
        readonly configurationSchema?: LanguageModelConfigurationSchema;
    }

    export interface ProvideLanguageModelChatResponseOptions {
        /** Per-model values the user picked, validated against `configurationSchema`. */
        readonly modelConfiguration?: { readonly [key: string]: unknown };
    }
}
