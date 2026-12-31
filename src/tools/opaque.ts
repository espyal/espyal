// Tools that run code of the repository which Espyal does not read: build scripts, plugins and configuration written as
// programs. The command is linked to the file that decides what runs, with a target that is explicitly not resolved.
import { posix } from "node:path";
import { inDir, opaque, options, range, type Call, type Effect, type Model } from "./types.js";

type Row = {
    commands: string;
    docs: string;
    /** Files that define what runs, the first that exists is used; `*.ext` matches a name in the directory. */
    files: string;
    what: string;
    /** Subcommands that run it (default: any command line). */
    subs?: string;
    /** Subcommands that only report. */
    not?: string;
    effects?: Effect[];
    /** Only when one of the files exists: without it, nothing of the repository runs. */
    needs?: true;
    option?: string; // names the file
};
const JS = (n: string) => ["js", "mjs", "cjs", "ts", "mts", "cts"].map((e) => `${n}.${e}`).join(" ");
const ROWS: Record<string, Row> = {
    gradle: {
        commands: "gradle gradlew",
        docs: "https://docs.gradle.org/current/userguide/writing_build_scripts.html",
        files: "build.gradle build.gradle.kts settings.gradle settings.gradle.kts",
        what: "Gradle build scripts are Groovy or Kotlin code",
    },
    maven: {
        commands: "mvn mvnw",
        docs: "https://maven.apache.org/guides/introduction/introduction-to-the-lifecycle.html",
        files: "pom.xml",
        what: "plugins configured in pom.xml run code",
    },
    ant: {
        commands: "ant",
        docs: "https://ant.apache.org/manual/using.html",
        files: "build.xml",
        what: "Ant targets are not read",
    },
    sbt: {
        commands: "sbt",
        docs: "https://www.scala-sbt.org/1.x/docs/Basic-Def.html",
        files: "build.sbt project/build.properties",
        what: "sbt build definitions are Scala code",
    },
    cmake: {
        commands: "cmake",
        docs: "https://cmake.org/cmake/help/latest/manual/cmake-language.7.html",
        files: "CMakeLists.txt CMakePresets.json",
        what: "CMake scripts are not read",
    },
    dotnet: {
        commands: "dotnet msbuild",
        docs: "https://learn.microsoft.com/en-us/visualstudio/msbuild/msbuild-targets",
        files: "Directory.Build.props Directory.Build.targets *.sln *.slnx *.csproj *.fsproj *.proj",
        what: "MSBuild targets are not read",
        subs: "build test run restore publish pack msbuild",
    },
    bazel: {
        commands: "bazel bazelisk",
        docs: "https://bazel.build/extending/rules",
        files: "MODULE.bazel WORKSPACE WORKSPACE.bazel BUILD BUILD.bazel",
        what: "Bazel rules are Starlark code",
        subs: "build test run coverage fetch query cquery aquery sync mod",
    },
    cargo: {
        commands: "cargo",
        docs: "https://doc.rust-lang.org/cargo/reference/build-scripts.html",
        files: "build.rs Cargo.toml",
        what: "Cargo build scripts and tests are Rust code",
        subs: "build b test t run r bench check c clippy doc d nextest",
    },
    "go generate": {
        commands: "go",
        docs: "https://pkg.go.dev/cmd/go",
        files: "go.mod",
        what: "go generate directives, tests and programs are not read",
        subs: "generate test run",
    },
    mage: {
        commands: "mage",
        docs: "https://magefile.org/",
        files: "magefile.go magefiles",
        what: "magefiles are Go code",
    },
    earthly: {
        commands: "earthly",
        docs: "https://docs.earthly.dev/docs/earthfile",
        files: "Earthfile",
        what: "Earthfiles are not read",
    },
    rake: {
        commands: "rake",
        docs: "https://ruby.github.io/rake/",
        files: "Rakefile rakefile Rakefile.rb",
        what: "Rakefiles are Ruby code",
    },
    bundler: {
        commands: "bundle bundler",
        docs: "https://bundler.io/man/gemfile.5.html",
        files: "Gemfile",
        what: "the Gemfile is Ruby code",
        subs: "install update",
        effects: ["installs", "network"],
    },
    eslint: {
        commands: "eslint",
        docs: "https://eslint.org/docs/latest/use/configure/configuration-files",
        files: `${JS("eslint.config")} .eslintrc.js .eslintrc.cjs .eslintrc.json .eslintrc.yml .eslintrc.yaml .eslintrc package.json`,
        what: "the ESLint configuration loads code and plugins",
        option: "-c --config",
    },
    prettier: {
        commands: "prettier",
        docs: "https://prettier.io/docs/configuration",
        files: `${JS("prettier.config")} ${JS(".prettierrc")} .prettierrc .prettierrc.json .prettierrc.yaml .prettierrc.yml .prettierrc.toml`,
        what: "the Prettier configuration loads code and plugins",
        needs: true,
        option: "--config",
    },
    stylelint: {
        commands: "stylelint",
        docs: "https://stylelint.io/user-guide/configure/",
        files: `${JS("stylelint.config")} .stylelintrc.js .stylelintrc.cjs .stylelintrc .stylelintrc.json .stylelintrc.yml`,
        what: "the Stylelint configuration loads code and plugins",
        option: "-c --config",
    },
    webpack: {
        commands: "webpack webpack-cli",
        docs: "https://webpack.js.org/configuration/",
        files: JS("webpack.config"),
        what: "the webpack configuration is code",
        option: "-c --config",
    },
    vite: {
        commands: "vite",
        docs: "https://vite.dev/config/",
        files: JS("vite.config"),
        what: "the Vite configuration is code",
        option: "-c --config",
    },
    rollup: {
        commands: "rollup",
        docs: "https://rollupjs.org/configuration-options/",
        files: JS("rollup.config"),
        what: "the Rollup configuration is code",
    },
    jest: {
        commands: "jest",
        docs: "https://jestjs.io/docs/configuration",
        files: `${JS("jest.config")} jest.config.json package.json`,
        what: "tests and the Jest configuration are code",
        option: "-c --config",
    },
    vitest: {
        commands: "vitest",
        docs: "https://vitest.dev/config/",
        files: `${JS("vitest.config")} ${JS("vite.config")} package.json`,
        what: "tests and the Vitest configuration are code",
        option: "-c --config",
    },
    mocha: {
        commands: "mocha",
        docs: "https://mochajs.org/#configuring-mocha-nodejs",
        files: ".mocharc.js .mocharc.cjs .mocharc.json .mocharc.yaml .mocharc.yml package.json",
        what: "tests are code",
    },
    playwright: {
        commands: "playwright",
        docs: "https://playwright.dev/docs/test-configuration",
        files: JS("playwright.config"),
        what: "tests and the Playwright configuration are code",
        subs: "test",
    },
    tsup: {
        commands: "tsup",
        docs: "https://tsup.egoist.dev/#using-custom-configuration",
        files: `${JS("tsup.config")} package.json`,
        what: "the tsup configuration is code",
    },
    pytest: {
        commands: "pytest py.test",
        docs: "https://docs.pytest.org/en/stable/reference/fixtures.html",
        files: "conftest.py tests/conftest.py pytest.ini pyproject.toml tox.ini setup.cfg",
        what: "tests and conftest.py are Python code",
    },
    pylint: {
        commands: "pylint",
        docs: "https://pylint.readthedocs.io/en/latest/user_guide/configuration/all-options.html#init-hook",
        files: ".pylintrc pylintrc pyproject.toml setup.cfg tox.ini",
        what: "the Pylint configuration can run code (init-hook, load-plugins)",
        needs: true,
        option: "--rcfile",
    },
    flake8: {
        commands: "flake8",
        docs: "https://flake8.pycqa.org/en/latest/user/configuration.html#using-local-plugins",
        files: ".flake8 setup.cfg tox.ini",
        what: "the Flake8 configuration can load local plugins",
        needs: true,
        option: "--config",
    },
    mypy: {
        commands: "mypy dmypy",
        docs: "https://mypy.readthedocs.io/en/stable/extending_mypy.html#configuring-mypy-to-use-plugins",
        files: "mypy.ini .mypy.ini pyproject.toml setup.cfg",
        what: "the mypy configuration can load plugins",
        needs: true,
        option: "--config-file",
    },
    nox: {
        commands: "nox",
        docs: "https://nox.thea.codes/en/stable/config.html",
        files: "noxfile.py",
        what: "noxfile.py is Python code",
        option: "-f --noxfile",
    },
    invoke: {
        commands: "invoke inv",
        docs: "https://docs.pyinvoke.org/en/stable/getting-started.html",
        files: "tasks.py tasks/__init__.py",
        what: "tasks.py is Python code",
    },
    "python build": {
        commands: "pyproject-build",
        docs: "https://peps.python.org/pep-0517/",
        files: "setup.py pyproject.toml",
        what: "the build backend runs the project's build code",
    },
    rubocop: {
        commands: "rubocop",
        docs: "https://docs.rubocop.org/rubocop/extensions.html",
        files: ".rubocop.yml",
        what: "the RuboCop configuration can require code",
        needs: true,
        option: "-c --config",
    },
    rspec: {
        commands: "rspec",
        docs: "https://rspec.info/features/3-13/rspec-core/command-line/",
        files: ".rspec spec/spec_helper.rb Gemfile",
        what: "specs are Ruby code",
    },
    phpstan: {
        commands: "phpstan",
        docs: "https://phpstan.org/config-reference#bootstrap",
        files: "phpstan.neon phpstan.neon.dist phpstan.dist.neon",
        what: "the PHPStan configuration can load PHP files",
        needs: true,
        option: "-c --configuration",
    },
    phpunit: {
        commands: "phpunit",
        docs: "https://docs.phpunit.de/en/12.0/configuration.html",
        files: "phpunit.xml phpunit.xml.dist phpunit.dist.xml",
        what: "tests are PHP code",
        option: "-c --configuration",
    },
    "golangci-lint": {
        commands: "golangci-lint",
        docs: "https://golangci-lint.run/docs/plugins/",
        files: ".golangci.yml .golangci.yaml .golangci.toml .golangci.json",
        what: "the golangci-lint configuration can load plugins",
        subs: "run custom",
        needs: true,
        option: "-c --config",
    },
    tflint: {
        commands: "tflint",
        docs: "https://github.com/terraform-linters/tflint/blob/master/docs/user-guide/plugins.md",
        files: ".tflint.hcl",
        what: "the TFLint configuration loads plugins",
        needs: true,
        option: "-c --config",
    },
    checkov: {
        commands: "checkov",
        docs: "https://www.checkov.io/2.Basics/CLI%20Command%20Reference.html",
        files: ".checkov.yaml .checkov.yml",
        what: "the Checkov configuration can load external checks",
        needs: true,
        option: "--config-file",
    },
    danger: {
        commands: "danger danger-js",
        docs: "https://danger.systems/js/reference",
        files: "dangerfile.js dangerfile.ts Dangerfile",
        what: "the Dangerfile is code",
    },
    terraform: {
        commands: "terraform tofu terragrunt",
        docs: "https://developer.hashicorp.com/terraform/language/resources/provisioners/local-exec",
        files: "main.tf *.tf terragrunt.hcl",
        what: "providers, external data sources and provisioners run code",
        subs: "init plan apply destroy refresh import test run-all",
    },
    mkdocs: {
        commands: "mkdocs",
        docs: "https://www.mkdocs.org/user-guide/configuration/#hooks",
        files: "mkdocs.yml mkdocs.yaml",
        what: "the MkDocs configuration loads plugins and hooks",
        subs: "build serve gh-deploy",
        option: "-f --config-file",
    },
    sphinx: {
        commands: "sphinx-build sphinx-autobuild",
        docs: "https://www.sphinx-doc.org/en/master/usage/configuration.html",
        files: "conf.py docs/conf.py docs/source/conf.py doc/conf.py",
        what: "conf.py is Python code",
    },
    helm: {
        commands: "helm",
        docs: "https://helm.sh/docs/topics/plugins/",
        files: "Chart.yaml",
        what: "a Helm plugin of the repository",
        subs: "plugin",
    },
    ansible: {
        commands: "ansible-playbook",
        docs: "https://docs.ansible.com/ansible/latest/playbook_guide/playbooks_intro.html",
        files: "ansible.cfg",
        what: "playbooks run commands",
    },
    renovate: {
        commands: "renovate",
        docs: "https://docs.renovatebot.com/configuration-options/#postupgradetasks",
        files: "renovate.json renovate.json5 .github/renovate.json .renovaterc .renovaterc.json config.js",
        what: "the Renovate configuration can name commands",
    },
};

function resolver(r: Row): Model["resolve"] {
    const names = r.files.split(" ");
    const subs = r.subs?.split(" ");
    return (c: Call) => {
        const o = options(c.args, [r.option ?? "", "-C --chdir -p --project --manifest-path -f --file"].join(" "));
        if (o.has("--version", "--help") || (o.has("-V", "-h") && !o.pos.length)) return null;
        // A subcommand is the first operand, or (`gradle`, `mvn`) does not exist.
        if (subs && !o.pos.slice(0, 2).some((i) => subs.includes(c.args[i] ?? ""))) return null;
        const given = r.option && o.value(...r.option.split(" "));
        const find = (): string | null => {
            if (given) return c.repo.has(inDir(c.cwd, given)) ? inDir(c.cwd, given) : null;
            const near = c.repo.up(
                c.cwd,
                names.filter((n) => !n.includes("*"))
            );
            if (near) return near;
            const ext = names.filter((n) => n.startsWith("*.")).map((n) => n.slice(1));
            return ext.length
                ? ([...c.repo.paths].find(
                      (p) => posix.dirname(p) === posix.normalize(c.cwd) && ext.some((e) => p.endsWith(e))
                  ) ?? null)
                : null;
        };
        const file = c.cwd === "?" ? null : find();
        if (r.needs && !file && !given) return r.effects ? { effects: r.effects } : null;
        return {
            configs: file ? [file] : [],
            steps: [opaque(names[0], r.what, file ?? undefined)],
            effects: [...(r.effects ?? []), "runs-configuration"],
        };
    };
}
export const OPAQUE_MODELS: Model[] = Object.entries(ROWS).map(([name, r]) => ({
    name,
    commands: r.commands.split(" "),
    docs: r.docs,
    resolve: resolver(r),
}));

const FILES = Object.values(ROWS).flatMap((r) => r.files.split(" ").map((f) => posix.basename(f)));
const FILE_NAMES = new Set(FILES.filter((f) => !f.startsWith("*")));
const FILE_ENDS = FILES.filter((f) => f.startsWith("*")).map((f) => f.slice(1));
/** A file name that decides what one of these tools runs. */
export const isOpaqueConfig = (name: string) => FILE_NAMES.has(name) || FILE_ENDS.some((e) => name.endsWith(e));

/** Programs that run the command in their own arguments, and nothing else. */
const WRAPPERS: Record<string, [valued: string, operands: number, docs: string]> = {
    timeout: [
        "-s --signal -k --kill-after",
        1,
        "https://www.gnu.org/software/coreutils/manual/html_node/timeout-invocation.html",
    ],
    nice: ["-n --adjustment", 0, "https://www.gnu.org/software/coreutils/manual/html_node/nice-invocation.html"],
    ionice: ["-c -n -p", 0, "https://man7.org/linux/man-pages/man1/ionice.1.html"],
    stdbuf: ["-i -o -e", 0, "https://www.gnu.org/software/coreutils/manual/html_node/stdbuf-invocation.html"],
    setsid: ["", 0, "https://man7.org/linux/man-pages/man1/setsid.1.html"],
    "xvfb-run": [
        "-n --server-num -s --server-args -e --error-file -f --auth-file -p --xauth-protocol -w --wait",
        0,
        "https://manpages.debian.org/stable/xvfb/xvfb-run.1.en.html",
    ],
    xargs: [
        "-I -n -P -L -d -s -E -a --arg-file --delimiter --max-args --max-procs --max-lines --replace",
        0,
        "https://www.gnu.org/software/findutils/manual/html_node/find_html/Invoking-xargs.html",
    ],
    "cross-env": ["", 0, "https://github.com/kentcdodds/cross-env"],
    "cross-env-shell": ["", 0, "https://github.com/kentcdodds/cross-env"],
    dotenv: ["-e -v -c", 0, "https://github.com/entropitor/dotenv-cli"],
};
export const WRAPPER_MODELS: Model[] = Object.entries(WRAPPERS).map(([name, [valued, operands, docs]]) => ({
    name,
    commands: [name],
    docs,
    resolve: (c) => {
        const o = options(c.args, valued, true);
        let i = o.pos[0] ?? (o.rest < c.args.length ? o.rest : -1);
        if (i < 0) return null;
        i += operands;
        // `cross-env NAME=value command`
        while (/^[\w]+=/.test(c.args[i] ?? "")) i++;
        if (c.args[i] === "--") i++;
        return i < c.args.length ? { exec: i } : null;
    },
}));
// Ruby's `bundle exec` runs the command with the Gemfile's gems.
export const BUNDLE_EXEC: Model = {
    name: "bundle exec",
    commands: ["bundle", "bundler"],
    docs: "https://bundler.io/man/bundle-exec.1.html",
    resolve: (c) => {
        const i = c.args.indexOf("exec");
        return i === 0 && range(1, c.args.length).length ? { exec: 1, effects: ["runs-configuration"] } : null;
    },
};
