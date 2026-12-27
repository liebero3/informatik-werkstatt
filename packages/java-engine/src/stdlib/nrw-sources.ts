/**
 * Clean-Room MIT Pure-Java Implementation of all 9 official NRW Abitur Data Structures
 * (`@oide/java-engine/stdlib`).
 *
 * Implemented strictly from the public MSW-NRW Abitur API specification:
 *   1. `List<ContentType>`
 *   2. `Stack<ContentType>`
 *   3. `Queue<ContentType>`
 *   4. `BinaryTree<ContentType>`
 *   5. `ComparableContent<ContentType>`
 *   6. `BinarySearchTree<ContentType extends ComparableContent<ContentType>>`
 *   7. `Vertex`
 *   8. `Edge`
 *   9. `Graph`
 *
 * Iron rule: 100% Pure-Java bytecode — zero JS re-entrancy, zero external deps.
 */

import { analyzeProgram, withLibraryNames, type SourceFileInput } from "../semantics/index.js";
import { extractDeclaredTypeNames } from "./source-scan.js";

export const NRW_LIST_SOURCE = `public class List<ContentType> {
  private static class ListNode<T> {
    T content;
    ListNode<T> next;
    ListNode<T> prev;

    ListNode(T content) {
      this.content = content;
      this.next = null;
      this.prev = null;
    }
  }

  private ListNode<ContentType> first;
  private ListNode<ContentType> last;
  private ListNode<ContentType> current;

  public List() {
    this.first = null;
    this.last = null;
    this.current = null;
  }

  public boolean isEmpty() {
    return this.first == null;
  }

  public boolean hasAccess() {
    return this.current != null;
  }

  public void next() {
    if (this.hasAccess()) {
      this.current = this.current.next;
    }
  }

  public void toFirst() {
    if (!this.isEmpty()) {
      this.current = this.first;
    }
  }

  public void toLast() {
    if (!this.isEmpty()) {
      this.current = this.last;
    }
  }

  public ContentType getContent() {
    if (this.hasAccess()) {
      return this.current.content;
    }
    return null;
  }

  public void setContent(ContentType pContent) {
    if (pContent != null && this.hasAccess()) {
      this.current.content = pContent;
    }
  }

  public void insert(ContentType pContent) {
    if (pContent == null) {
      return;
    }
    if (this.hasAccess()) {
      ListNode<ContentType> node = new ListNode<ContentType>(pContent);
      ListNode<ContentType> before = this.current.prev;
      node.next = this.current;
      node.prev = before;
      this.current.prev = node;
      if (before != null) {
        before.next = node;
      } else {
        this.first = node;
      }
    } else if (this.isEmpty()) {
      ListNode<ContentType> node = new ListNode<ContentType>(pContent);
      this.first = node;
      this.last = node;
    }
  }

  public void append(ContentType pContent) {
    if (pContent == null) {
      return;
    }
    ListNode<ContentType> node = new ListNode<ContentType>(pContent);
    if (this.isEmpty()) {
      this.first = node;
      this.last = node;
    } else {
      this.last.next = node;
      node.prev = this.last;
      this.last = node;
    }
  }

  public void concat(List<ContentType> pList) {
    if (pList == null || pList == this || pList.isEmpty()) {
      return;
    }
    if (this.isEmpty()) {
      this.first = pList.first;
      this.last = pList.last;
    } else {
      this.last.next = pList.first;
      pList.first.prev = this.last;
      this.last = pList.last;
    }
    pList.first = null;
    pList.last = null;
    pList.current = null;
  }

  public void remove() {
    if (!this.hasAccess() || this.isEmpty()) {
      return;
    }
    ListNode<ContentType> before = this.current.prev;
    ListNode<ContentType> after = this.current.next;
    if (before != null) {
      before.next = after;
    } else {
      this.first = after;
    }
    if (after != null) {
      after.prev = before;
    } else {
      this.last = before;
    }
    this.current = after;
  }
}
`;

export const NRW_STACK_SOURCE = `public class Stack<ContentType> {
  private static class StackNode<T> {
    T content;
    StackNode<T> next;

    StackNode(T content, StackNode<T> next) {
      this.content = content;
      this.next = next;
    }
  }

  private StackNode<ContentType> head;

  public Stack() {
    this.head = null;
  }

  public boolean isEmpty() {
    return this.head == null;
  }

  public void push(ContentType pContent) {
    if (pContent != null) {
      this.head = new StackNode<ContentType>(pContent, this.head);
    }
  }

  public void pop() {
    if (!this.isEmpty()) {
      this.head = this.head.next;
    }
  }

  public ContentType top() {
    if (!this.isEmpty()) {
      return this.head.content;
    }
    return null;
  }
}
`;

export const NRW_QUEUE_SOURCE = `public class Queue<ContentType> {
  private static class QueueNode<T> {
    T content;
    QueueNode<T> next;

    QueueNode(T content) {
      this.content = content;
      this.next = null;
    }
  }

  private QueueNode<ContentType> head;
  private QueueNode<ContentType> tail;

  public Queue() {
    this.head = null;
    this.tail = null;
  }

  public boolean isEmpty() {
    return this.head == null;
  }

  public void enqueue(ContentType pContent) {
    if (pContent == null) {
      return;
    }
    QueueNode<ContentType> node = new QueueNode<ContentType>(pContent);
    if (this.isEmpty()) {
      this.head = node;
      this.tail = node;
    } else {
      this.tail.next = node;
      this.tail = node;
    }
  }

  public void dequeue() {
    if (!this.isEmpty()) {
      this.head = this.head.next;
      if (this.head == null) {
        this.tail = null;
      }
    }
  }

  public ContentType front() {
    if (!this.isEmpty()) {
      return this.head.content;
    }
    return null;
  }
}
`;

export const NRW_BINARY_TREE_SOURCE = `public class BinaryTree<ContentType> {
  private static class BTNode<T> {
    T content;
    BinaryTree<T> left;
    BinaryTree<T> right;

    BTNode(T content) {
      this.content = content;
      this.left = new BinaryTree<T>();
      this.right = new BinaryTree<T>();
    }
  }

  private BTNode<ContentType> node;

  public BinaryTree() {
    this.node = null;
  }

  public BinaryTree(ContentType pContent) {
    if (pContent != null) {
      this.node = new BTNode<ContentType>(pContent);
    } else {
      this.node = null;
    }
  }

  public BinaryTree(
      ContentType pContent,
      BinaryTree<ContentType> pLeftTree,
      BinaryTree<ContentType> pRightTree) {
    if (pContent != null) {
      this.node = new BTNode<ContentType>(pContent);
      if (pLeftTree != null) {
        this.node.left = pLeftTree;
      }
      if (pRightTree != null) {
        this.node.right = pRightTree;
      }
    } else {
      this.node = null;
    }
  }

  public boolean isEmpty() {
    return this.node == null;
  }

  public void setContent(ContentType pContent) {
    if (pContent != null) {
      if (this.isEmpty()) {
        this.node = new BTNode<ContentType>(pContent);
      } else {
        this.node.content = pContent;
      }
    }
  }

  public ContentType getContent() {
    if (this.isEmpty()) {
      return null;
    }
    return this.node.content;
  }

  public void setLeftTree(BinaryTree<ContentType> pTree) {
    if (!this.isEmpty() && pTree != null) {
      this.node.left = pTree;
    }
  }

  public void setRightTree(BinaryTree<ContentType> pTree) {
    if (!this.isEmpty() && pTree != null) {
      this.node.right = pTree;
    }
  }

  public BinaryTree<ContentType> getLeftTree() {
    if (!this.isEmpty()) {
      return this.node.left;
    }
    return null;
  }

  public BinaryTree<ContentType> getRightTree() {
    if (!this.isEmpty()) {
      return this.node.right;
    }
    return null;
  }
}
`;

export const NRW_COMPARABLE_CONTENT_SOURCE = `public interface ComparableContent<ContentType> {
  public boolean isGreater(ContentType pContent);
  public boolean isEqual(ContentType pContent);
  public boolean isLess(ContentType pContent);
}
`;

export const NRW_BINARY_SEARCH_TREE_SOURCE = `public class BinarySearchTree<ContentType extends ComparableContent<ContentType>> {
  private static class BSTNode<T extends ComparableContent<T>> {
    T content;
    BinarySearchTree<T> left;
    BinarySearchTree<T> right;

    BSTNode(T content) {
      this.content = content;
      this.left = new BinarySearchTree<T>();
      this.right = new BinarySearchTree<T>();
    }
  }

  private BSTNode<ContentType> node;

  public BinarySearchTree() {
    this.node = null;
  }

  public boolean isEmpty() {
    return this.node == null;
  }

  public void insert(ContentType pContent) {
    if (pContent == null) {
      return;
    }
    if (this.isEmpty()) {
      this.node = new BSTNode<ContentType>(pContent);
    } else if (pContent.isLess(this.node.content)) {
      this.node.left.insert(pContent);
    } else if (pContent.isGreater(this.node.content)) {
      this.node.right.insert(pContent);
    }
  }

  public ContentType search(ContentType pContent) {
    if (this.isEmpty() || pContent == null) {
      return null;
    }
    ContentType cur = this.node.content;
    if (pContent.isLess(cur)) {
      return this.node.left.search(pContent);
    }
    if (pContent.isGreater(cur)) {
      return this.node.right.search(pContent);
    }
    if (pContent.isEqual(cur)) {
      return cur;
    }
    return null;
  }

  public void remove(ContentType pContent) {
    if (this.isEmpty() || pContent == null) {
      return;
    }
    ContentType cur = this.node.content;
    if (pContent.isLess(cur)) {
      this.node.left.remove(pContent);
    } else if (pContent.isGreater(cur)) {
      this.node.right.remove(pContent);
    } else if (pContent.isEqual(cur)) {
      if (this.node.left.isEmpty() && this.node.right.isEmpty()) {
        this.node = null;
      } else if (this.node.left.isEmpty()) {
        this.node = this.node.right.node;
      } else if (this.node.right.isEmpty()) {
        this.node = this.node.left.node;
      } else {
        BinarySearchTree<ContentType> minTree = this.node.right;
        while (!minTree.node.left.isEmpty()) {
          minTree = minTree.node.left;
        }
        ContentType successor = minTree.node.content;
        this.node.content = successor;
        this.node.right.remove(successor);
      }
    }
  }

  public ContentType getContent() {
    if (this.isEmpty()) {
      return null;
    }
    return this.node.content;
  }

  public BinarySearchTree<ContentType> getLeftTree() {
    if (!this.isEmpty()) {
      return this.node.left;
    }
    return null;
  }

  public BinarySearchTree<ContentType> getRightTree() {
    if (!this.isEmpty()) {
      return this.node.right;
    }
    return null;
  }
}
`;

export const NRW_VERTEX_SOURCE = `public class Vertex {
  private String id;
  private boolean mark;

  public Vertex(String pID) {
    this.id = pID;
    this.mark = false;
  }

  public String getID() {
    return this.id;
  }

  public void setMark(boolean pMark) {
    this.mark = pMark;
  }

  public boolean isMarked() {
    return this.mark;
  }
}
`;

export const NRW_EDGE_SOURCE = `public class Edge {
  private Vertex[] vertices;
  private double weight;
  private boolean mark;

  public Edge(Vertex pVertex, Vertex pAnotherVertex, double pWeight) {
    this.vertices = new Vertex[2];
    this.vertices[0] = pVertex;
    this.vertices[1] = pAnotherVertex;
    this.weight = pWeight;
    this.mark = false;
  }

  public Vertex[] getVertices() {
    Vertex[] copy = new Vertex[2];
    copy[0] = this.vertices[0];
    copy[1] = this.vertices[1];
    return copy;
  }

  public double getWeight() {
    return this.weight;
  }

  public void setWeight(double pWeight) {
    this.weight = pWeight;
  }

  public void setMark(boolean pMark) {
    this.mark = pMark;
  }

  public boolean isMarked() {
    return this.mark;
  }
}
`;

export const NRW_GRAPH_SOURCE = `public class Graph {
  private List<Vertex> vertices;
  private List<Edge> edges;

  public Graph() {
    this.vertices = new List<Vertex>();
    this.edges = new List<Edge>();
  }

  public boolean isEmpty() {
    return this.vertices.isEmpty();
  }

  public void addVertex(Vertex pVertex) {
    if (pVertex == null || pVertex.getID() == null) {
      return;
    }
    if (this.getVertex(pVertex.getID()) == null) {
      this.vertices.append(pVertex);
    }
  }

  public void addEdge(Edge pEdge) {
    if (pEdge == null) {
      return;
    }
    Vertex[] endpoints = pEdge.getVertices();
    if (endpoints == null || endpoints.length < 2) {
      return;
    }
    Vertex v0 = endpoints[0];
    Vertex v1 = endpoints[1];
    if (v0 == null || v1 == null || v0 == v1) {
      return;
    }
    if (this.getVertex(v0.getID()) != v0 || this.getVertex(v1.getID()) != v1) {
      return;
    }
    if (this.getEdge(v0, v1) == null) {
      this.edges.append(pEdge);
    }
  }

  public void removeVertex(Vertex pVertex) {
    if (pVertex == null) {
      return;
    }
    this.edges.toFirst();
    while (this.edges.hasAccess()) {
      Edge e = this.edges.getContent();
      Vertex[] endpoints = e.getVertices();
      if (endpoints[0] == pVertex || endpoints[1] == pVertex) {
        this.edges.remove();
      } else {
        this.edges.next();
      }
    }
    this.vertices.toFirst();
    while (this.vertices.hasAccess()) {
      if (this.vertices.getContent() == pVertex) {
        this.vertices.remove();
        return;
      }
      this.vertices.next();
    }
  }

  public void removeEdge(Edge pEdge) {
    if (pEdge == null) {
      return;
    }
    this.edges.toFirst();
    while (this.edges.hasAccess()) {
      if (this.edges.getContent() == pEdge) {
        this.edges.remove();
        return;
      }
      this.edges.next();
    }
  }

  public Vertex getVertex(String pID) {
    if (pID == null) {
      return null;
    }
    this.vertices.toFirst();
    while (this.vertices.hasAccess()) {
      Vertex v = this.vertices.getContent();
      if (v.getID() != null && v.getID().equals(pID)) {
        return v;
      }
      this.vertices.next();
    }
    return null;
  }

  public List<Vertex> getVertices() {
    List<Vertex> copy = new List<Vertex>();
    this.vertices.toFirst();
    while (this.vertices.hasAccess()) {
      copy.append(this.vertices.getContent());
      this.vertices.next();
    }
    return copy;
  }

  public Edge getEdge(Vertex pVertex, Vertex pAnotherVertex) {
    if (pVertex == null || pAnotherVertex == null) {
      return null;
    }
    this.edges.toFirst();
    while (this.edges.hasAccess()) {
      Edge e = this.edges.getContent();
      Vertex[] endpoints = e.getVertices();
      if ((endpoints[0] == pVertex && endpoints[1] == pAnotherVertex)
          || (endpoints[0] == pAnotherVertex && endpoints[1] == pVertex)) {
        return e;
      }
      this.edges.next();
    }
    return null;
  }

  public List<Edge> getEdges() {
    List<Edge> copy = new List<Edge>();
    this.edges.toFirst();
    while (this.edges.hasAccess()) {
      copy.append(this.edges.getContent());
      this.edges.next();
    }
    return copy;
  }

  public List<Edge> getEdges(Vertex pVertex) {
    List<Edge> result = new List<Edge>();
    if (pVertex == null) {
      return result;
    }
    this.edges.toFirst();
    while (this.edges.hasAccess()) {
      Edge e = this.edges.getContent();
      Vertex[] endpoints = e.getVertices();
      if (endpoints[0] == pVertex || endpoints[1] == pVertex) {
        result.append(e);
      }
      this.edges.next();
    }
    return result;
  }

  public List<Vertex> getNeighbours(Vertex pVertex) {
    List<Vertex> result = new List<Vertex>();
    if (pVertex == null) {
      return result;
    }
    this.edges.toFirst();
    while (this.edges.hasAccess()) {
      Edge e = this.edges.getContent();
      Vertex[] endpoints = e.getVertices();
      if (endpoints[0] == pVertex) {
        result.append(endpoints[1]);
      } else if (endpoints[1] == pVertex) {
        result.append(endpoints[0]);
      }
      this.edges.next();
    }
    return result;
  }

  public void setAllVertexMarks(boolean pMark) {
    this.vertices.toFirst();
    while (this.vertices.hasAccess()) {
      this.vertices.getContent().setMark(pMark);
      this.vertices.next();
    }
  }

  public void setAllEdgeMarks(boolean pMark) {
    this.edges.toFirst();
    while (this.edges.hasAccess()) {
      this.edges.getContent().setMark(pMark);
      this.edges.next();
    }
  }

  public boolean allVerticesMarked() {
    this.vertices.toFirst();
    while (this.vertices.hasAccess()) {
      if (!this.vertices.getContent().isMarked()) {
        return false;
      }
      this.vertices.next();
    }
    return true;
  }

  public boolean allEdgesMarked() {
    this.edges.toFirst();
    while (this.edges.hasAccess()) {
      if (!this.edges.getContent().isMarked()) {
        return false;
      }
      this.edges.next();
    }
    return true;
  }
}
`;

export interface NrwStdlibModule {
  readonly className: string;
  readonly fileName: string;
  readonly source: string;
}

export const NRW_STDLIB_MODULES: readonly NrwStdlibModule[] = [
  { className: "List", fileName: "List.java", source: NRW_LIST_SOURCE },
  { className: "Stack", fileName: "Stack.java", source: NRW_STACK_SOURCE },
  { className: "Queue", fileName: "Queue.java", source: NRW_QUEUE_SOURCE },
  { className: "BinaryTree", fileName: "BinaryTree.java", source: NRW_BINARY_TREE_SOURCE },
  { className: "ComparableContent", fileName: "ComparableContent.java", source: NRW_COMPARABLE_CONTENT_SOURCE },
  { className: "BinarySearchTree", fileName: "BinarySearchTree.java", source: NRW_BINARY_SEARCH_TREE_SOURCE },
  { className: "Vertex", fileName: "Vertex.java", source: NRW_VERTEX_SOURCE },
  { className: "Edge", fileName: "Edge.java", source: NRW_EDGE_SOURCE },
  { className: "Graph", fileName: "Graph.java", source: NRW_GRAPH_SOURCE },
];

/** Classes other classes of this library are built on. */
const NRW_BASE_CLASSES = ["List", "Vertex", "Edge", "ComparableContent"];
const USES_BASE_CLASSES = /\b(?:Edge|Graph|BinarySearchTree)\b/;

/**
 * Returns `SourceFileInput[]` for all 9 NRW Abitur data structures, without those the user
 * defined in `userFiles`.
 *
 * These classes have no package. So an own `List` with the methods of the exam takes the place of this
 * one, as it does in Java, and `Graph` gives such lists. If `Graph` cannot work with it, Java would
 * report an error in the middle of `Graph`; here `Graph` keeps the `List` of this library.
 */
export function getNrwStdlibSources(
  userFiles: readonly SourceFileInput[] = [],
): readonly SourceFileInput[] {
  const userDeclaredNames = extractDeclaredTypeNames(userFiles);
  const sourcesWith = (kept: readonly string[]): readonly SourceFileInput[] =>
    NRW_STDLIB_MODULES.filter((mod) => !userDeclaredNames.has(mod.className) || kept.includes(mod.className)).map((mod) => ({
      uri: `stdlib:///nrw/${mod.fileName}`,
      source: withLibraryNames(mod.source, kept, userDeclaredNames),
    }));
  const replaced = NRW_BASE_CLASSES.filter((name) => userDeclaredNames.has(name));
  if (replaced.length === 0) return sourcesWith([]);
  if (!userFiles.some(({ source }) => USES_BASE_CLASSES.test(source))) return sourcesWith(replaced);
  const works = (sources: readonly SourceFileInput[]): boolean =>
    !analyzeProgram([...sources, ...userFiles]).diagnostics.some((d) => d.severity === "error" && d.uri.startsWith("stdlib:///nrw/"));
  const attempts = [[], ...replaced.map((name) => [name])].map(sourcesWith);
  return attempts.find(works) ?? sourcesWith(replaced);
}
