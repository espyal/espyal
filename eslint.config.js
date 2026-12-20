import tseslint from "typescript-eslint";

export default tseslint.config(
    // Fixtures are analysed input (some deliberately invalid), not project code.
    { ignores: ["build/**", "node_modules/**", "test/fixtures/**"] },
    {
        files: ["src/**/*.ts", "test/**/*.ts"],
        extends: [...tseslint.configs.recommended],
        rules: {
            "@typescript-eslint/no-unused-vars": ["warn", { argsIgnorePattern: "^_" }],
        },
    }
);
