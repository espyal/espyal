// Classes: fields, private members, static blocks, accessors. Inert fixture.
class Base {
    constructor(v) {
        this.v = v;
    }
}
class Counter extends Base {
    #count = 0;
    static instances = 0;
    static {
        Counter.instances = 0;
    }
    get count() {
        return this.#count;
    }
    #bump() {
        this.#count++;
    }
    has(o) {
        return #count in o;
    }
    inc() {
        this.#bump();
        super.toString();
        return new.target;
    }
}
module.exports = Counter;
